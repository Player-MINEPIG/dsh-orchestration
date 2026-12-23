import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {createNativeHarness} from './native-harness.mjs';
import {registerExecutor} from './executor-fixture.mjs';

async function until(service, predicate) {
  for (let n=0;n<400;n++) {
    const snapshot=await service.reconcile({conversationId:'main'});
    if (predicate(snapshot)) return snapshot;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  throw new Error('The native task return did not reach the canonical steward conversation');
}

for (const kind of ['personal','workbench']) test(`asynchronous execution results return to their exact ${kind} steward request`,{timeout:15000},async()=>{
  const h=await createNativeHarness({config:{role:'both',nodeId:'central',schedulerEnabled:false,projectAgentOptions:{provider:'test-offline',model:'script'}}});
  try {
    const service=h.ctx.taskSystem,s=service.steward,ledger=h.ledger;
    service.projects.saveSettings({root:join(h.dir,'projects'),expectedRevision:0});
    h.adapter.script.push('The requested work has been dispatched.','The MBP result is now available in this conversation.');
    await s.send({conversationId:'main',commandId:'origin',text:'Run the authorized bounded task on MBP.',target:{kind}});
    const initial=await until(s,value=>value.messages.some(message=>message.commandId==='origin'&&message.state.kind==='completed'));
    const original=initial.messages.find(message=>message.commandId==='origin');
    registerExecutor(ledger,'mbp',{nodeId:'mbp',roles:['executor'],enabled:true,capabilities:[],workspaceIds:[],models:[{provider:'fixture',model:'small',reasoningEfforts:[]}]});
    const origin={kind:'session',nodeId:'central',sessionId:original.source.sessionId,cwd:original.source.cwd,stewardMessageId:original.id,executionNodeId:'mbp',composition:{provider:'test-offline',model:'script',tools:[]}};
    const task=ledger.withDispatchOrigin(origin,()=>ledger.createTask('task',{title:'Bounded MBP task',policy:{settlementQuietMs:0}}).value);
    const run=ledger.withDispatchOrigin(origin,()=>ledger.createRun('run',{taskId:task.taskId,route:{nodeId:'mbp',provider:'fixture',model:'small',requiredCapabilities:[]}}).value);
    const attempt=ledger.claim('claim',{runId:run.runId,nodeId:'mbp',ttlMs:10000}).value.attempt;
    ledger.submit('result',{runId:run.runId,nodeId:'mbp',attemptId:attempt.attemptId,fence:attempt.fence,outcome:'success',summary:'A bounded remote result',report:{title:'Result',body:'MBP completed the isolated fixture'}});
    service.tick();
    const returned=await until(s,value=>value.messages.some(message=>message.text==='The MBP result is now available in this conversation.'));
    const reply=returned.messages.find(message=>message.text==='The MBP result is now available in this conversation.');
    assert.equal(reply.replyTo,original.id);assert.deepEqual(reply.source,original.source);assert.deepEqual(reply.scope,original.scope);
    assert.equal(ledger.getRun(run.runId).route.nodeId,'mbp');
    await s.reconcile({conversationId:'main'});
    assert.equal(s.snapshot({conversationId:'main'}).messages.filter(message=>message.text===reply.text).length,1,'reading again does not repeat the native result');
  } finally {await h.dispose();}
});

test('MBP sends to one central steward, executes in its local native session and receives the canonical result',{timeout:20000},async()=>{
  const central=await createNativeHarness({config:{role:'planner',nodeId:'central',schedulerEnabled:false,projectAgentOptions:{provider:'test-offline',model:'script'}},script:[{name:'task_dispatch',args:{commandId:'mbp-dispatch',title:'Bounded device task',description:'Complete the isolated device fixture.'}},'The MBP task was dispatched.','The local execution finished and this is the shared result.']});
  const executor=await createNativeHarness({executionRoot:true,config:{role:'executor',nodeId:'mbp'},script:[{name:'task_submit_result',args:{outcome:'success',summary:'Executed on MBP',reportTitle:'MBP result',reportBody:'The actual MBP native agent executed this fixture.'}}]});
  const {generateKeyPairSync}=await import('node:crypto');
  const {SessionId}=await import('@deepseek-ai/dsh-session');
  const {RemoteGateway,RemoteClient,RemoteLedgerClient,RecoveryStore,ExecutorWorker,IdentityVerifier,nativeExecutionAdapter}=await import('../../packages/task-system/dist/remote/api.js');
  const {EXECUTOR_OPERATIONS}=await import('../../packages/task-system/dist/remote/protocol.js');
  const {invokeStewardRemote}=await import('../../packages/task-system/dist/steward-remote.js');
  const stores=['server','client','worker'].map(name=>new RecoveryStore(join(executor.dir,name+'.sqlite')));
  let gateway,worker,client;
  try {
    const ledger=central.ledger,s=central.ctx.taskSystem.steward;
    central.ctx.taskSystem.projects.saveSettings({root:join(central.dir,'projects'),expectedRevision:0});
    registerExecutor(ledger,'mbp',{nodeId:'mbp',roles:['executor'],enabled:true,capabilities:[],workspaceIds:[],models:[{provider:'test-offline',model:'script',reasoningEfforts:[]}]});
    const keys=generateKeyPairSync('ed25519');
    const peer={keyId:'mbp-key',nodeId:'mbp',publicKey:keys.publicKey,audience:'central',operations:EXECUTOR_OPERATIONS,workspaces:[],capabilities:['steward:main']};
    gateway=new RemoteGateway({role:'planner',nodeId:'central',ledger,store:stores[0],verifier:new IdentityVerifier({audience:'central',peers:[peer]}),steward:(method,args,nodeId)=>invokeStewardRemote(s,method,args,nodeId)});
    client=new RemoteClient({endpoint:'https://isolated.invalid/commands',nodeId:'mbp',keyId:peer.keyId,audience:'central',privateKey:keys.privateKey,store:stores[1],fetch:async(_url,options)=>new Response(JSON.stringify(await gateway.handle(options.body)))});
    const remote=new RemoteLedgerClient(client,'mbp');
    worker=new ExecutorWorker({ledger:remote,store:stores[2],provider:nativeExecutionAdapter(executor.ctx.taskSystem.native,{provider:'test-offline',models:[{model:'script',reasoningEfforts:[]}],capabilities:[]}),projectRoot:()=>executor.dir,policy:{role:'executor',nodeId:'mbp',capabilities:[],workspaces:[]}});
    const {Workbench}=await import('../../packages/task-system/dist/workbench.js');
    const wb=new Workbench(ledger);
    wb.manage('pay-project','create_project',{projectId:'pay',title:'工资核算',goal:'隔离验证',state:'active'});
    const capture={source:'web',commandId:'note-from-mbp',text:'确认重复扫码判定规则'};
    const receipt=await remote.stewardCall('personalCapture',[capture]);
    assert.deepEqual(receipt,await remote.stewardCall('personalCapture',[capture]));
    assert.equal((await remote.stewardCall('personalInbox',[{}])).items[0].id,receipt.id);
    const file={kind:'file',commandId:'file-from-mbp',id:receipt.id,title:capture.text,project:'pay',branch:null,newBranch:'扫码计件',due:'2026-12-23',action:'决策'};
    await remote.stewardCall('personalWrite',[file]);
    wb.manage('org','create_domain',{domainId:'org',title:'万金公司数字化'});
    const options=()=>remote.stewardCall('personalRead',[{kind:'domains',project:'pay',page:0}]);
    const org=(await options()).items[0];
    assert.equal(org.linked,false);
    const assign={kind:'domains',project:'pay',commandId:'domains-from-mbp',changes:[{id:org.id,revision:org.revision,linked:true}],create:'员工系统'};
    assert.deepEqual(await remote.stewardCall('personalWrite',[assign]),await remote.stewardCall('personalWrite',[assign]));
    const grouped=()=>remote.stewardCall('personalOverview',[{detail:true,groups:{id:'org',page:0}}]);
    assert.equal((await options()).items.filter(r=>r.linked).length,2);
    assert.equal((await grouped()).attention,1);
    assert.deepEqual((await grouped()).groups.items.map(r=>r.count),[1,1,0]);
    assert.deepEqual(s.personalOverview({project:'pay'}).summary.domains,['万金公司数字化','员工系统']);
    const read=()=>remote.stewardCall('personalOverview',[{project:'pay',detail:true}]);
    const inline=async()=>(await remote.stewardCall('personalOverview',[{detail:true}])).items.find(p=>p.id==='pay').preview;
    assert.deepEqual((await inline()).tasks,(await read()).tasks);
    assert.equal((await inline()).branches[0].title,'扫码计件');
    assert.equal((await read()).summary.focus.action,'决策');
    assert.equal((await read()).summary.counts.mine,1);
    wb.manage('course-project','create_project',{projectId:'course',title:'培训',goal:'课程练习',state:'active'});
    const list=()=>remote.stewardCall('personalOverview',[{}]);
    const order={kind:'order',commandId:'mbp-drag',project:'course',operation:{anchor:'pay',placement:'before'},revision:(await list()).revision};
    await remote.stewardCall('personalWrite',[order]);
    assert.deepEqual((await list()).items.map(row=>row.id),['course','pay']);
    assert.equal(s.personalOverview({}).revision,order.revision+1);
    await remote.stewardCall('personalWrite',[{kind:'complete',commandId:'mbp-complete',id:receipt.id,revision:1,done:true}]);
    assert.equal((await inline()).tasks[0].done,true);
    assert.equal((await read()).summary.done,1);
    assert.equal((await read()).summary.counts.done,1);
    assert.equal(ledger.snapshot().runs.length,0);
    assert.equal(central.adapter.requests.length,0);
    assert.equal(executor.adapter.requests.length,0);
    await remote.stewardCall('send',[{conversationId:'main',commandId:'from-mbp',text:'Execute the bounded task on an eligible device.',target:{kind:'workbench'}}]);
    const initial=await until(s,value=>value.messages.some(message=>message.commandId==='from-mbp'&&message.state.kind==='completed'));
    const original=initial.messages.find(message=>message.commandId==='from-mbp');
    assert.equal(original.originNodeId,'mbp');assert.equal(original.source.nodeId,'central');
    const [run]=ledger.snapshot().runs;assert.ok(run,'the real steward tool creates one central run');assert.equal(run.route.nodeId,'mbp');assert.equal(run.dispatchOrigin.stewardMessageId,original.id);
    const [executed]=await worker.pollOnce(1);assert.equal(executed.status,'fulfilled');assert.equal(executed.value.state,'acknowledged');
    assert.equal(ledger.getRun(run.runId).state,'succeeded');assert.equal(executor.adapter.requests.length,1);
    wb.manage('associate','link_backlog_task',{backlogId:(await read()).branches[0].id,taskId:run.taskId});
    assert.equal((await read()).summary.done,2);
    assert.equal((await read()).summary.total,2);
    assert.equal((await grouped()).groups.projectCount,2);
    assert.equal((await grouped()).items.find(r=>r.id==='pay').done,2);
    const attempt=ledger.snapshot().attempts.find(item=>item.runId===run.runId);assert.ok(attempt.sessionId);
    assert.ok(await executor.ctx.sessionPersistence.stat(SessionId(attempt.sessionId)));assert.ok(!await central.ctx.sessionPersistence.stat(SessionId(attempt.sessionId)));
    assert.equal(executor.ledger.snapshot().tasks.length,0,'execution does not fork the central business ledger');
    central.ctx.taskSystem.tick();
    const finished=await until(s,value=>value.messages.some(message=>message.text==='The local execution finished and this is the shared result.'));
    const result=finished.messages.find(message=>message.text==='The local execution finished and this is the shared result.');assert.equal(result.replyTo,original.id);
    const fromMbp=await remote.stewardCall('reconcile',[{conversationId:'main'}]);
    assert.deepEqual(fromMbp.messages.map(message=>message.id),finished.messages.map(message=>message.id),'the local entry reads the exact central message identities');
    assert.equal((await worker.pollOnce(1)).length,0);assert.equal(executor.adapter.requests.length,1);
  } finally {
    await worker?.dispose();await client?.dispose();await gateway?.dispose();for(const store of stores)store.close();
    await executor.dispose();await central.dispose();
  }
});
