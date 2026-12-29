import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { PluginHandlerContext, PluginServerContext } from '@getpaseo/plugin/server';
import contribute from '../index.server';
import { AgentPortService } from '../server/agent-ports';
import { BrowserManager } from '../server/browser-manager';
import { CALLER_TTL_MS, CallerAccess } from '../server/caller-access';
import type { OwnedSocket } from '../server/proc-ports';
import type { PaseoWorkspace } from '../server/service';
import type { BrowserSession } from '../shared/browser';

type Paseo=PluginHandlerContext['paseo'];
type Workspace=PaseoWorkspace&{background?:boolean};
type Agent={id:string;workspaceId:string|null;title:string;status:string;provider:string;archivedAt:null;labels:Record<string,string>};
/** What the owner of a session set for it: the workspaces it may see, and whether the folder with the browser data is inside. */
type Limit={workspaces:readonly string[];dataFolder?:boolean};
type Caller={id?:string;limit?:Limit;permissions?:readonly string[];used?:string[]};
const OWNER=['daemon.read','daemon.manage','workspace.read','workspace.write','workspace.manage'];
const workspace=(id:string,extra:Partial<Workspace>={})=>({id,projectId:'project-'+id,projectRootPath:'/work/'+id,workspaceDirectory:'/work/'+id,projectDisplayName:'Project '+id,name:'Name of '+id,archivingAt:null,scripts:[],...extra}) as unknown as Workspace;
const agent=(id:string,workspaceId:string|null):Agent=>({id,workspaceId,title:'Title of '+id,status:'idle',provider:'example',archivedAt:null,labels:{'server-browser.workspace':workspaceId??''}});
const tick=()=>new Promise(resolve=>setImmediate(resolve));

/** A daemon with workspaces and Agents, and the plugin on it. */
async function host(t:TestContext,ids:string[],options:{scoped?:boolean;ports?:[number,string][];saved?:string[];ownLimit?:Limit}={}){
  const {scoped=true}=options,dataRoot=await mkdtemp(path.join(tmpdir(),'sb-caller-'));
  const daemon={workspaces:ids.map(id=>workspace(id)),agents:[] as Agent[],failing:new Set<string>(),created:[] as {by:string;workspaceId:string}[],sent:[] as string[],beforeCreate:async()=>{}};
  /** One client. A caller's is limited by the host, and once closed it fails every request, those under way too. */
  const client=(by:'plugin'|'caller',limit?:Limit)=>{
    const used:string[]=[],over=()=>new Error('Caller-scoped context.paseo cannot be used after its handler returned');
    let closed=false,end!:(error:Error)=>void;const ended=new Promise<never>((_,reject)=>{end=reject;});ended.catch(()=>{});
    const sees=(id:string|null)=>!limit||id!==null&&limit.workspaces.includes(id);
    const request=async<T>(name:string,run:()=>T|Promise<T>):Promise<T>=>{
      if(closed)throw over();
      used.push(name);
      return Promise.race([tick().then(()=>{if(daemon.failing.has(by))throw new Error('daemon reconnecting');return run();}),ended]);
    };
    const paseo={
      workspaces:{
        // The host leaves out what a caller may not see without a word.
        list:({includeBackground}:{includeBackground?:boolean})=>request(includeBackground?'workspaces.list with background':'workspaces.list',()=>({entries:daemon.workspaces.filter(item=>(includeBackground||!item.background)&&sees(item.id)),pageInfo:{hasMore:false,nextCursor:null}})),
        ref:({id}:{id:string})=>({agents:{create:({labels}:{labels:Record<string,string>})=>request('agents.create',async()=>{
          await daemon.beforeCreate();const made={...agent('agent-new',id),labels};daemon.agents.push(made);daemon.created.push({by,workspaceId:id});
          return {id:made.id,send:(text:string)=>request('agents.send',()=>{daemon.sent.push(text);})};
        })}}),
      },
      agents:{
        list:({filter}:{filter:{labels:Record<string,string>}})=>request('agents.list',()=>({entries:daemon.agents.filter(item=>sees(item.workspaceId)&&item.labels['server-browser.workspace']===filter.labels['server-browser.workspace']).map(item=>({agent:item})),pageInfo:{hasMore:false}})),
        ref:(id:string)=>({refresh:()=>request('agents.refresh',()=>{const found=daemon.agents.find(item=>item.id===id);if(found&&!sees(found.workspaceId))throw new Error(`Agent ${id} is outside session scope`);return found?{agent:found}:null;})}),
      },
      terminals:{list:({cwd}:{cwd:string})=>request('terminals.list',()=>{if(limit&&!limit.dataFolder)throw new Error(`Path ${cwd} is outside session scope`);return {entries:[]};})},
      config:{get:()=>request('config.get',()=>({config:{agentProfiles:[{id:'everyday',name:'Everyday',provider:'example',model:'m1'}]}}))},
      providers:{snapshot:()=>request('providers.snapshot',()=>({entries:[{provider:'example',status:'ready',models:[{id:'m1',isDefault:true}]}]}))},
    } as unknown as Paseo;
    return {paseo,used,close(){closed=true;end(over());}};
  };
  // The real manager on throwaway folders, without a browser. calls: what it was asked about which workspace.
  const manager=new BrowserManager({dataRoot,runtimeRoot:dataRoot}),calls:string[]=[],restored:string[][]=[];
  const session=(workspaceId:string):BrowserSession=>({workspaceId,status:'running',title:'Page of '+workspaceId,url:`https://${workspaceId}.example/`,mode:'manual',width:1120,height:720,tabs:[],agentId:'agent-'+workspaceId,error:null,agentBusy:false,activity:[]});
  const answers={
    restore:async(valid:string[])=>{restored.push(valid);},start:async(id:string)=>session(id),state:async(id:string)=>session(id),getAgentId:async(id:string)=>'agent-'+id,setAgentId:async()=>{},setAgentAvailability:()=>{},
    frame:async(id:string)=>({sessionRevision:'r',session:session(id),frame:null}),action:async(id:string)=>session(id),input:async(id:string)=>({status:'applied',applied:1,continuation:null,session:session(id)}),
    diagnostics:async(id:string)=>({session:session(id),checks:[],health:{}}),read:async(id:string)=>({title:session(id).title}),
  };
  for(const [name,answer] of Object.entries(answers) as [string,(...args:never[])=>unknown][])Object.assign(manager,{[name]:(...args:never[])=>{if(typeof args[0]==='string'&&!name.startsWith('setAgentA'))calls.push(`${name} ${args[0]}`);return answer(...args);}});
  for(const id of options.saved??ids){await mkdir(path.join(dataRoot,id,'profile'),{recursive:true,mode:0o700});await writeFile(path.join(dataRoot,id,'profile','Cookies'),'login');}
  const own=client('plugin',options.ownLimit),handlers=new Map<string,(input:unknown,context:unknown)=>Promise<any>>(),events=new Map<string,(event:unknown,context:unknown)=>unknown>();
  const server={
    ...(scoped?{paseo:own.paseo}:{}),registerProvider(){},registerSettings:()=>({read:async()=>({status:'ready',revision:'r1',values:{language:'zh-CN'}}),subscribe:()=>()=>{}}),
    handle:(contract:{name:string},handler:never)=>{handlers.set(contract.name,handler);},on:(name:string,handler:never)=>{events.set(name,handler);return()=>{};},before:()=>()=>{},
  } as unknown as PluginServerContext;
  const socket=([port,agentId]:[number,string])=>({family:'tcp',address:'127.0.0.1',port,inode:String(port),owner:{pid:port,startTicks:1,fd:'3',name:'node',agentId,agentCwd:null}}) as OwnedSocket;
  // Only the scan is replaced: which workspaces the service hears about is up to the plugin entry.
  const scan=async()=>({supported:true,sockets:(options.ports??[]).map(socket),partial:false,scannedAt:Date.now()});
  const ports=new AgentPortService(async paseo=>(await paseo.workspaces.list({page:{limit:200}})).entries,{scanner:{scan}});
  const stop=contribute(server,{manager,ports}) as ()=>Promise<void>;
  t.after(async()=>{await stop();await rm(dataRoot,{recursive:true,force:true});});
  let sessions=0;
  /** An RPC as the host runs it: from Paseo 0.23 with a client of its caller's, closed when the handler returns, or when the host gives up on it. */
  const start=(name:string,input:unknown,caller:Caller={})=>{
    const used=scoped?client('caller',caller.limit):own;
    const context={paseo:used.paseo,...(scoped?{account:{id:'account',permissions:caller.permissions??OWNER},origin:{sessionId:caller.id??`session-${++sessions}`}}:{})};
    const answer=handlers.get(name)!(input,context).finally(()=>{if(scoped){used.close();caller.used?.push(...used.used);}});
    return {answer,giveUp:()=>used.close()};
  };
  const call=(name:string,input:unknown={},caller:Caller={})=>start(name,input,caller).answer;
  return {daemon,call,start,calls,restored,own,emit:(name:string,event:unknown)=>events.get(name)!(event,{paseo:own.paseo}),kept:async()=>(await readdir(dataRoot)).sort()};
}
const leftovers=async(call:(name:string,input?:unknown,caller?:Caller)=>Promise<any>,caller?:Caller)=>(await call('browser.orphans',{},caller)).items.map((item:{workspaceId:string})=>item.workspaceId).sort();
const HIDDEN=/只有能看到这台主机上全部工作区的账号/;
const limited:Limit={workspaces:['one']};

test('a limited caller neither sees nor deletes the browser data of a workspace hidden from them, and the owner is not told that it is left behind',async t=>{
  const {call,kept}=await host(t,['one','two'],{saved:['one','two','gone']});
  await assert.rejects(leftovers(call,{limit:limited}),HIDDEN);
  for(const id of ['two','one','gone'])for(const rpc of ['browser.orphan.delete','browser.orphan.stop'])await assert.rejects(call(rpc,{workspaceId:id},{limit:limited}),HIDDEN,`${rpc} ${id}`);
  assert.deepEqual(await kept(),['gone','one','two']);
  assert.deepEqual(await leftovers(call),['gone'],'right after a limited caller asked');
  await assert.rejects(call('browser.orphan.delete',{workspaceId:'two'}),/该工作区仍可用/,'nor can the owner delete what an open workspace uses');
  await assert.rejects(call('browser.orphan.stop',{workspaceId:'two'}),/该工作区仍可用/);
  assert.deepEqual(await call('browser.orphan.delete',{workspaceId:'gone'}),{deleted:true});
  assert.deepEqual(await kept(),['one','two'],'the owner keeps all of it');
});

test('leftovers stay hidden from a caller whose limit happens to cover every open workspace, or the folder of the browser data',async t=>{
  const {daemon,call,kept}=await host(t,['one','two'],{saved:['one','gone']});
  const everyWorkspace:Limit={workspaces:['one','two']},homeFolder:Limit={workspaces:['one'],dataFolder:true};
  for(const limit of [everyWorkspace,homeFolder]){
    await assert.rejects(leftovers(call,{limit}),HIDDEN);await assert.rejects(call('browser.orphan.delete',{workspaceId:'gone'},{limit}),HIDDEN);
  }
  daemon.workspaces=[];
  await assert.rejects(call('browser.orphan.delete',{workspaceId:'one'},{limit:{workspaces:['elsewhere']}}),HIDDEN,'with no workspace open, every list holds them all');
  assert.deepEqual(await kept(),['gone','one']);
  assert.deepEqual(await leftovers(call),['gone','one'],'to the owner they are both left behind now');
});

test('stopping and deleting leftovers takes the permission to manage workspaces; seeing them does not',async t=>{
  const {call,kept}=await host(t,['one'],{saved:['gone']}),caller={permissions:OWNER.filter(item=>item!=='workspace.manage')};
  assert.deepEqual(await leftovers(call,caller),['gone']);
  for(const rpc of ['browser.orphan.delete','browser.orphan.stop'])await assert.rejects(call(rpc,{workspaceId:'gone'},caller),/当前账号不能停止或删除/);
  assert.deepEqual(await kept(),['gone']);
});

test('nothing is a leftover while the plugin cannot list the workspaces itself, or the caller cannot',async t=>{
  const {daemon,call,kept}=await host(t,['one'],{saved:['one','gone']});
  assert.deepEqual(await leftovers(call),['gone']);
  for(const by of ['plugin','caller']){
    daemon.failing=new Set([by]);
    await assert.rejects(call('browser.orphan.delete',{workspaceId:'gone'}),/daemon reconnecting/,by);
    await assert.rejects(call('browser.orphan.stop',{workspaceId:'gone'}),/daemon reconnecting/,by);
    await assert.rejects(leftovers(call),/daemon reconnecting/,by);
  }
  assert.deepEqual(await kept(),['gone','one']);
  daemon.failing=new Set();
  assert.deepEqual(await call('browser.orphan.delete',{workspaceId:'gone'}),{deleted:true});
  assert.deepEqual(await kept(),['one']);
});

test('a workspace in the background or still being archived is not left behind, and has no browser of its own either',async t=>{
  const {daemon,call,kept}=await host(t,['one','hidden','leaving']);
  daemon.workspaces=[workspace('one'),workspace('hidden',{background:true}),workspace('leaving',{archivingAt:'2026-12-29T00:00:00Z'})];
  assert.deepEqual(await leftovers(call),[]);
  for(const id of ['hidden','leaving']){
    await assert.rejects(call('browser.orphan.delete',{workspaceId:id}),/该工作区仍可用/);
    await assert.rejects(call('browser.state',{workspaceId:id}),/该工作区已不可用/);
  }
  assert.deepEqual(await kept(),['hidden','leaving','one']);
  assert.deepEqual((await call('browser.options')).workspaces.map((item:{id:string})=>item.id),['one']);
});

test('a workspace the owner sees is not left behind, even if the plugin\'s own client misses it',async t=>{
  // Nothing on the host keeps an access plugin from limiting other plugins' sessions.
  const {call,kept}=await host(t,['one','two'],{saved:['one','two','gone'],ownLimit:{workspaces:['one']}});
  assert.deepEqual(await leftovers(call),['gone']);
  await assert.rejects(call('browser.orphan.delete',{workspaceId:'two'}),/该工作区仍可用/);
  assert.deepEqual(await kept(),['gone','one','two']);
});

test('a workspace archived between the two lists does not cost the owner the leftovers',async t=>{
  const {daemon,call,own}=await host(t,['one'],{saved:['gone']});
  // The caller's list misses one the plugin has just read.
  daemon.workspaces.push(workspace('leaving-now'));
  const list=own.paseo.workspaces.list.bind(own.paseo.workspaces);let reads=0;
  own.paseo.workspaces.list=(async(input:never)=>{const page=await list(input);if(++reads===1)daemon.workspaces.pop();return page;}) as never;
  assert.deepEqual(await leftovers(call),['gone']);
  assert.equal(reads,2,'looked at once more, with fresh lists');
});

test('after a reload every browser is restored, whoever asks first',async t=>{
  for(const [name,input] of [['browser.overview',{}],['browser.options',{}],['browser.state',{workspaceId:'one'}],['browser.frame',{workspaceId:'one',after:null}]] as const){
    const {call,restored}=await host(t,['one','two']);
    await call(name,input,{limit:limited});await tick();
    assert.deepEqual(restored,[['one','two']],name);
  }
});

test('an archived workspace that comes back gets its browser back, however little the first caller to list it may see',async t=>{
  const {daemon,call,emit}=await host(t,['one','two']);
  const [one,two]=daemon.workspaces;
  assert.equal((await call('browser.state',{workspaceId:'two'})).workspaceId,'two');
  daemon.workspaces=[one];await emit('workspace.archived',{workspace:two});
  await call('browser.overview',{},{limit:limited});
  await assert.rejects(call('browser.state',{workspaceId:'two'}),/该工作区已不可用/);
  daemon.workspaces=[one,two];
  await call('browser.overview',{},{limit:limited});
  assert.equal((await call('browser.state',{workspaceId:'two'})).workspaceId,'two');
});

const target={tabId:'t',viewRevision:'v'};
const PER_WORKSPACE=(workspaceId:string):[string,Record<string,unknown>][]=>[
  ['browser.start',{workspaceId}],['browser.state',{workspaceId}],['browser.frame',{workspaceId,after:null,quality:'sharp'}],['browser.action',{workspaceId,action:{kind:'back'},target}],
  ['browser.input',{workspaceId,viewerId:'v',seq:1,target,events:[{kind:'text',text:'x'}]}],['browser.services',{workspaceId}],['browser.ports',{workspaceId}],['browser.agent',{workspaceId}],
  ['browser.diagnostics',{workspaceId}],['browser.read',{workspaceId,mode:'article'}],
];

test('every RPC about one workspace is refused when the caller\'s own list lacks it, and works in their own',async t=>{
  const {daemon,call,calls}=await host(t,['one','two']);
  daemon.agents=[agent('agent-one','one'),agent('agent-two','two')];
  // The owner has just used both, so every cache is warm.
  for(const id of ['one','two'])for(const [name,input] of PER_WORKSPACE(id))await call(name,input);
  calls.length=0;
  for(const [name,input] of PER_WORKSPACE('two'))await assert.rejects(call(name,input,{limit:limited}),/该工作区已不可用/,name);
  assert.equal(calls.join(),'','the browser is not touched');
  for(const [name,input] of PER_WORKSPACE('one'))await call(name,input,{limit:limited});
  assert(calls.length>0&&calls.every(item=>item.endsWith(' one')),'only their own workspace is');
});

test('a workspace created a moment ago shows at once, also to a caller whose list is kept',async t=>{
  const {daemon,call,emit}=await host(t,['one']),names=async()=>(await call('browser.options',{},{id:'phone'})).workspaces.map((item:{id:string})=>item.id);
  assert.deepEqual(await names(),['one']);
  daemon.workspaces.push(workspace('new'));await emit('workspace.created',{workspace:{id:'new'}});
  assert.deepEqual(await names(),['one','new']);
});

test('overview and options hold the caller\'s own workspaces, whoever asked just before',async t=>{
  for(const first of ['owner','limited']){
    const {daemon,call}=await host(t,['one','two']);
    daemon.agents=[agent('agent-one','one'),agent('agent-two','two')];
    const read=async(caller:Caller)=>{const [overview,options]=[await call('browser.overview',{},caller),await call('browser.options',{},caller)];return {overview,options,text:JSON.stringify([overview,options])};};
    if(first==='owner')await read({});
    const [theirs,atOnce]=await Promise.all([read({limit:limited}),read({})]),owner=await read({});
    assert.deepEqual(theirs.overview.items.map((item:{workspace:{id:string}})=>item.workspace.id),['one'],first);
    assert.equal(theirs.overview.items[0].agent.title,'Title of agent-one');
    assert(!/two/.test(theirs.text),'no name, page, Agent or id of the hidden one');
    assert.deepEqual(theirs.options.profiles.map((item:{id:string})=>item.id),['everyday']);
    for(const result of [atOnce,owner]){assert.equal(result.overview.items.length,2);assert.equal(result.options.workspaces.length,2);}
    assert.notEqual(theirs.overview.revision,owner.overview.revision,'one revision never stands for two different answers');
    assert.deepEqual(Object.keys(await call('browser.overview',{revision:theirs.overview.revision},{limit:limited})).sort(),['checkedAt','revision','unchanged'],'an unchanged one still costs a revision only');
  }
});

test('ports are those of Agents in the caller\'s workspaces; the others are neither listed nor opened',async t=>{
  const ports:[number,string][]=[[3000,'agent-one'],[4000,'agent-two'],[5000,'agent-nowhere'],[6000,'agent-closed']];
  const {daemon,call,calls}=await host(t,['one','two'],{ports});
  daemon.agents=[agent('agent-one','one'),agent('agent-two','two'),agent('agent-nowhere',null),agent('agent-closed','archived')];
  const rows=async(caller:Caller)=>{const result=await call('browser.ports',{workspaceId:'one'},caller);return {...result,ports:[...result.items,...result.others].map((row:{port:number})=>row.port)};};
  const open=(port:number,caller:Caller)=>call('browser.action',{workspaceId:'one',action:{kind:'openPort',port},target},caller);
  const owner=await rows({});assert.deepEqual(owner.ports,[3000,4000,5000,6000]);
  // A limit that covers every open workspace does not cover Agents that belong to none.
  for(const [limit,expected] of [[limited,[3000]],[{workspaces:['one','two']},[3000,4000]]] as const){
    const theirs=await rows({limit});
    assert.deepEqual(theirs.ports,expected);assert.notEqual(theirs.revision,owner.revision);
    assert(!/nowhere|closed/.test(JSON.stringify(theirs)));
    calls.length=0;
    for(const [port] of ports)if(expected.includes(port as never))await open(port,{limit});else await assert.rejects(open(port,{limit}),new RegExp(`端口 ${port} 不在 Agent 开的端口列表里`));
    assert.equal(calls.filter(item=>item==='action one').length,expected.length);
  }
  assert.deepEqual((await rows({})).ports,[3000,4000,5000,6000]);
  for(const [port] of ports)await open(port,{});
});

test('a browser Agent is created to the end after the host gave up on the RPC, with the permission the host would ask for',async t=>{
  const {daemon,call,start,calls}=await host(t,['one','two']);
  let reached!:()=>void,release!:()=>void;const creating=new Promise<void>(resolve=>{reached=resolve;});
  daemon.beforeCreate=()=>{reached();return new Promise(resolve=>{release=resolve;});};
  await assert.rejects(call('browser.agent',{workspaceId:'one'},{permissions:OWNER.filter(item=>item!=='workspace.write')}),/当前账号不能启动 Agent/);
  assert(!calls.includes('start one'),'a caller who may not start an Agent does not start the browser for one either');
  const slow=start('browser.agent',{workspaceId:'one'}),second=call('browser.agent',{workspaceId:'one'});
  await creating;slow.giveUp();release();
  assert.equal((await second).agentId,'agent-new','another device waiting for the same Agent gets it');
  await slow.answer;
  assert.deepEqual(daemon.created,[{by:'plugin',workspaceId:'one'}]);assert.equal(daemon.sent.length,1,'and it is introduced to its browser');
});

test('a caller\'s client is asked for their own list, folder and profiles only: nothing shared or late depends on it',async t=>{
  const {daemon,call}=await host(t,['one','two'],{ports:[[3000,'agent-one'],[5000,'agent-nowhere']],saved:['one','two','gone']}),used:string[]=[];
  daemon.agents=[agent('agent-one','one'),agent('agent-nowhere',null)];
  for(const [name,input] of [['browser.overview',{}],['browser.options',{}],...PER_WORKSPACE('one'),...PER_WORKSPACE('two'),['browser.orphans',{}],['browser.orphan.stop',{workspaceId:'gone'}],['browser.orphan.delete',{workspaceId:'gone'}]] as [string,unknown][])await call(name,input,{used});
  assert.deepEqual([...new Set(used)].sort(),['config.get','terminals.list','workspaces.list']);
});

test('a poll costs a list of the caller\'s once in a while, and a new limit applies by then; no list serves another session or account',async()=>{
  let now=1_000,lists=0,limit=['one','two'];
  const own={} as Paseo,caller=()=>({workspaces:{list:async()=>{lists++;return {entries:limit.map(id=>workspace(id)),pageInfo:{hasMore:false}};}}}) as unknown as Paseo;
  const access=new CallerAccess(own,async()=>[],'/data',()=>now);
  const context=(sessionId:string|undefined,account='a')=>({paseo:caller(),account:{id:account},origin:sessionId?{sessionId}:{}}) as unknown as PluginHandlerContext;
  for(let index=0;index<40;index++){await access.require(context('phone'),'two');now+=CALLER_TTL_MS/40-1;}
  assert.equal(lists,1,'forty polls');
  await access.require(context('computer'),'two');assert.equal(lists,2,'another session');
  await access.require(context('phone','b'),'two');assert.equal(lists,3,'the same session signed in to another account');
  await access.require(context(undefined),'two');await access.require(context(undefined),'two');assert.equal(lists,5,'a call that names no session is never kept');
  limit=['one'];
  assert.equal((await access.of(context('computer'))).sees('two'),true,'kept for a moment');
  now+=CALLER_TTL_MS;
  await assert.rejects(access.require(context('computer'),'two'),/该工作区已不可用/);assert.equal(lists,6,'a list just read is not read again');
  limit=['one','new'];
  await access.require(context('computer'),'new');assert.equal(lists,7,'a workspace the kept list lacks is confirmed at once');
  limit=['one'];access.invalidate();
  await assert.rejects(access.require(context('computer'),'new'),/该工作区已不可用/,'dropped with a workspace created');
  assert.equal((await access.of({paseo:own} as PluginHandlerContext)).sees('anything'),true,'the plugin\'s own client has no limit');
});

test('a list read while a workspace was created is not kept',async()=>{
  let release!:(entries:PaseoWorkspace[])=>void,lists=0;
  const paseo={workspaces:{list:()=>{lists++;return new Promise(resolve=>{release=entries=>resolve({entries,pageInfo:{hasMore:false}});});}}} as unknown as Paseo;
  const access=new CallerAccess({} as Paseo,async()=>[],'/data',()=>0),context={paseo,origin:{sessionId:'phone'}} as unknown as PluginHandlerContext;
  const before=access.of(context);access.invalidate();release([workspace('one')]);await before;
  const after=access.of(context);await tick();assert.equal(lists,2);release([workspace('one'),workspace('new')]);
  assert.equal((await after).sees('new'),true);
});

test('a host before Paseo 0.23 has one client for everything: no limit, no permission and no extra request',async t=>{
  const {daemon,call,own,kept}=await host(t,['one','two'],{scoped:false,saved:['one','two','gone'],ports:[[3000,'agent-one'],[5000,'agent-nowhere']]});
  daemon.agents=[agent('agent-one','one'),agent('agent-nowhere',null)];
  for(const [name,input] of PER_WORKSPACE('two'))await call(name,input);
  assert.equal((await call('browser.overview')).items.length,2);
  const ports=await call('browser.ports',{workspaceId:'one'});assert.deepEqual([...ports.items,...ports.others].map((row:{port:number})=>row.port),[3000,5000]);
  assert.deepEqual(await leftovers(call),['gone']);
  await call('browser.orphan.delete',{workspaceId:'gone'});assert.deepEqual(await kept(),['one','two']);
  assert(!own.used.includes('terminals.list'));
  assert(!own.used.includes('workspaces.list with background'),'an old host may not know the option');
  own.used.length=0;
  for(let index=0;index<20;index++)await call('browser.frame',{workspaceId:index%2?'one':'two',after:null});
  assert.deepEqual(own.used.filter(item=>item==='workspaces.list'),['workspaces.list'],'one listing for all polls, as before');
});
