import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {join} from 'node:path';
import {createNativeHarness} from './native-harness.mjs';
import {RemoteGateway,RemoteClient,RemoteLedgerClient,RecoveryStore,IdentityVerifier,signEnvelope} from '../../packages/task-system/dist/remote/api.js';
import {invokeStewardRemote,remoteStewardProxy} from '../../packages/task-system/dist/steward-remote.js';
const pause=()=>new Promise(resolve=>setTimeout(resolve,20));
async function done(s,id){for(let n=0;n<400;n++){const v=await s.reconcile({conversationId:'main',commandId:id});if(v.commandMessage?.state.kind==='completed')return v;await pause();}throw Error('central fixture did not settle');}

test('signed MBP bridge and central Web share exact durable message ids and native context without a local conversation',{timeout:20000},async()=>{
 const h=await createNativeHarness({config:{role:'both',projectAgentOptions:{provider:'test-offline',model:'script'}},script:['WEB_FIRST_REPLY','MBP_CONTINUED_REPLY']});
 const s=h.ctx.taskSystem.steward,keys=generateKeyPairSync('ed25519');
 const store=new RecoveryStore(join(h.dir,'bridge-server.sqlite')),clientStore=new RecoveryStore(join(h.dir,'bridge-client.sqlite'));
 const peer={keyId:'mbp',nodeId:'MBP',publicKey:keys.publicKey,audience:'central',operations:['steward'],workspaces:[],capabilities:['steward:main']};
 const gateway=new RemoteGateway({role:'both',nodeId:'central',ledger:h.ledger,store,verifier:new IdentityVerifier({audience:'central',peers:[peer]}),steward:(method,args,node)=>invokeStewardRemote(s,method,args,node)});
 let offline=false;
 const carrier=new RemoteClient({endpoint:'https://fixture.invalid/commands',nodeId:'MBP',audience:'central',keyId:'mbp',privateKey:keys.privateKey,store:clientStore,fetch:async(_url,options)=>{if(offline)throw Error('offline');return new Response(JSON.stringify(await gateway.handle(options.body)));}});
 const remote=new RemoteLedgerClient(carrier,'MBP');
 try {
  await s.send({conversationId:'main',commandId:'web-first',text:'WEB_FIRST_INPUT',target:{kind:'personal'}});const first=await done(s,'web-first');
  const fromMbp=await remote.stewardCall('reconcile',[{conversationId:'main'}]);
  assert.equal(fromMbp.authorityId,first.authorityId);assert.deepEqual(fromMbp.messages.map(m=>m.id),first.messages.map(m=>m.id));assert.equal(fromMbp.remoteSteward,true);
  const request={conversationId:'main',commandId:'mbp-second',text:'MBP_CONTINUE_INPUT',target:{kind:'personal'}};
  await remote.stewardCall('send',[request]);await done(s,'mbp-second');
  await remote.stewardCall('send',[request]);await s.send(request);assert.equal(h.adapter.requests.length,2,'the owner may inspect the same command from another entry without dispatching twice');
  const final=await remote.stewardCall('reconcile',[{conversationId:'main',commandId:'mbp-second'}]);
  const recovery=new DatabaseSync(join(h.dir,'bridge-server.sqlite'),{readOnly:true});try{const durable=recovery.prepare("SELECT result FROM commands WHERE operation='steward' AND expires IS NULL").all();assert.ok(durable.length>=1);assert.ok(durable.every(row=>JSON.stringify(JSON.parse(row.result)).length<512));}finally{recovery.close();}
  assert.equal(final.commandMessage.originNodeId,'MBP');assert.equal(final.commandMessage.id,s.store.commandMessage('main','mbp-second').id);
  assert.match(JSON.stringify(h.adapter.requests[1].messages),/WEB_FIRST_INPUT/);assert.match(JSON.stringify(h.adapter.requests[1].messages),/WEB_FIRST_REPLY/);
  assert.deepEqual(s.store.conversationIds(),['main']);
  assert.throws(()=>remoteStewardProxy(()=>assert.fail()).configureRouting({}),TypeError);
  assert.equal(remoteStewardProxy(()=>assert.fail()).then,undefined);
  offline=true;const before=s.store.messages('main').length;
  await assert.rejects(()=>remote.stewardCall('reconcile',[{conversationId:'main'}]));assert.equal(s.store.messages('main').length,before);
 }finally{await carrier.dispose();await gateway.dispose();store.close();clientStore.close();await h.dispose();}
});

test('executor access never implicitly grants steward access and bridge refuses other conversations or configuration',async()=>{
 const h=await createNativeHarness({config:{role:'planner'}}),keys=generateKeyPairSync('ed25519'),store=new RecoveryStore(join(h.dir,'denied.sqlite'));
 const base={version:1,keyId:'mbp',nodeId:'MBP',audience:'central',commandId:'denied',nonce:'unique',sequence:1,issuedAt:Date.now(),expiresAt:Date.now()+30000,operation:'steward',payload:{method:'snapshot',args:[{conversationId:'main'}]}};
 const peer={keyId:'mbp',nodeId:'MBP',publicKey:keys.publicKey,audience:'central',operations:['steward'],workspaces:[],capabilities:[]};
 let calls=0;const gateway=new RemoteGateway({role:'planner',nodeId:'central',ledger:h.ledger,store,verifier:new IdentityVerifier({audience:'central',peers:[peer]}),steward:async()=>{calls++;}});
 try{
  await assert.rejects(()=>gateway.handle(JSON.stringify(signEnvelope(base,keys.privateKey))),{code:'STEWARD_CONVERSATION_DENIED'});assert.equal(calls,0);
  for(const [i,method] of ['personalOverview','personalRead','personalWrite'].entries()){
   const payload={method,args:[method==='personalOverview'?{detail:true,groups:{page:0}}:{kind:'domains',project:'pay',...(method==='personalRead'?{page:0}:{changes:[],create:'私有',commandId:'unauthorized'})}]};
   const envelope={...base,sequence:i+2,nonce:'domain-'+i,commandId:'denied-'+i,payload};
   await assert.rejects(()=>gateway.handle(JSON.stringify(signEnvelope(envelope,keys.privateKey))),{code:'STEWARD_CONVERSATION_DENIED'});
  }
  assert.equal(calls,0,'executor must not read or mutate owner domain metadata');
  await assert.rejects(()=>invokeStewardRemote(h.ctx.taskSystem.steward,'snapshot',[{conversationId:'another-owner'}],'MBP'),{code:'STEWARD_CONVERSATION_DENIED'});
  await assert.rejects(()=>invokeStewardRemote(h.ctx.taskSystem.steward,'configureRouting',[{}],'MBP'),{code:'STEWARD_METHOD_DENIED'});
 }finally{await gateway.dispose();store.close();await h.dispose();}
});


test('bounded central pages retain complete message text, known-id updates and pagination',async()=>{
 const knownIds=['previous-message'];let last;
 const snapshot=input=>{last=input;const limit=input.limit??50;return {conversationId:'main',authorityId:'central',messages:Array.from({length:limit},(_,i)=>({id:String(i),text:'x'.repeat(10000)})),updates:input.knownIds.map(id=>({id,revision:2})),page:{limit,hasOlder:true}};};
 const service={reconcile:snapshot,snapshot};
 const value=await invokeStewardRemote(service,'reconcile',[{conversationId:'main',limit:50,knownIds}],'MBP');
 assert.deepEqual(last.knownIds,knownIds);assert.deepEqual(value.updates,[{id:'previous-message',revision:2}]);
 assert.ok(value.page.limit<50);assert.equal(value.page.hasOlder,true);assert.ok(value.messages.every(m=>m.text.length===10000));assert.ok(Buffer.byteLength(JSON.stringify(value))<110*1024);
});

test('Feishu text selects a preserved central clarification through the signed bridge exactly once',{timeout:15000},async()=>{
 const {routeStewardIm,stewardImQuestionId}=await import('../../packages/task-system/dist/steward-im.js');
 const h=await createNativeHarness({config:{role:'planner',nodeId:'central',projectAgentOptions:{provider:'test-offline',model:'script'}},script:['IM_RESOLVED_ORIGINAL_REPLY']});
 h.ctx.taskSystem.projects.saveSettings({root:join(h.dir,'projects'),expectedRevision:0});
 const s=h.ctx.taskSystem.steward,keys=generateKeyPairSync('ed25519'),store=new RecoveryStore(join(h.dir,'im-server.sqlite')),out=new RecoveryStore(join(h.dir,'im-client.sqlite'));
 const peer={keyId:'im',nodeId:'bridge',publicKey:keys.publicKey,audience:'central',operations:['steward'],workspaces:[],capabilities:['steward:main']};
 const gateway=new RemoteGateway({role:'planner',nodeId:'central',ledger:h.ledger,store,verifier:new IdentityVerifier({audience:'central',peers:[peer]}),steward:(method,args,node)=>invokeStewardRemote(s,method,args,node)});
 const carrier=new RemoteClient({endpoint:'https://fixture.invalid/commands',nodeId:'bridge',keyId:'im',audience:'central',privateKey:keys.privateKey,store:out,fetch:async(_url,options)=>new Response(JSON.stringify(await gateway.handle(options.body)))});
 const remote=new RemoteLedgerClient(carrier,'bridge');
 try{
  const input={conversationId:'main',commandId:'preserved-long-request',text:'请记住这条完整的跨设备通讯测试原文，这次需要在没有网页按钮的飞书私聊中明确选择新开普通话题，随后继续同一个中央管家的真实对话。',routingMode:'auto'};
  const pending=await s.send(input);assert.equal(pending.commandMessage,null);const q=pending.router.find(row=>row.commandId===input.commandId);assert.equal(q.phase,'clarifying');assert.ok(q.options.some(option=>option.action==='create-topic'));
  const replies=[],event={message:{key:'feishu|confirmation',text:`/new ${stewardImQuestionId(q)}`,command:{name:'new'},sender:{id:'owner',self:false},chat:{source:'feishu-owner',ref:{type:'direct',id:'private'}}},source:{writable:true},reply:async(text,options)=>replies.push({text,...options})};
  const bindings=[{sourceId:'feishu-owner',userId:'owner',chatId:'private'}],port={call:(method,args)=>remote.stewardCall(method,args)};
  await routeStewardIm(event,()=>assert.fail(),bindings,port,{pollMs:10,waitMs:3000});
  assert.match(replies[0].text,/IM_RESOLVED_ORIGINAL_REPLY/);assert.equal(s.store.commandMessage('main',input.commandId).text,input.text);assert.equal(h.adapter.requests.length,1);
  await routeStewardIm(event,()=>assert.fail(),bindings,port,{pollMs:10,waitMs:3000});assert.equal(h.adapter.requests.length,1);assert.match(replies[1].text,/IM_RESOLVED_ORIGINAL_REPLY/);
 }finally{await carrier.dispose();await gateway.dispose();store.close();out.close();await h.dispose();}
});
