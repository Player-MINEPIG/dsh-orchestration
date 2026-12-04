import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import http from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskLedger } from '../../dist/index.js';
import { RecoveryStore, IdentityVerifier, RemoteGateway, RemoteClient, RemoteLedgerClient, httpHandler, startSignedLoopbackCarrier, signEnvelope } from '../../dist/remote/api.js';

// Only this test request trusts this disposable CA; certificate verification stays enabled.
function tlsFetch(ca) {
  return (url, options={}) => new Promise((resolve,reject) => {
    const req=https.request(url,{method:options.method,headers:options.headers,signal:options.signal,ca},res=>{
      const chunks=[];res.on('data',b=>chunks.push(b));res.on('error',reject);
      res.on('end',()=>resolve(new Response(Buffer.concat(chunks),{status:res.statusCode,headers:res.headers})));
    });
    req.on('error',reject); req.end(options.body);
  });
}
const listen = server => new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',()=>resolve(server.address().port));});
const close = server => new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});

test('actual loopback TLS carrier validates its certificate and signed ledger flow; no external network', async()=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-tls-'));
  const cert=join(root,'fixture-cert.pem'), key=join(root,'fixture-key.pem');
  const result=spawnSync('openssl',['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1','-nodes','-keyout',key,'-out',cert,'-days','1','-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1,DNS:localhost'],{encoding:'utf8'});
  assert.equal(result.status,0,'OpenSSL must generate the disposable TLS test certificate');
  const ledger=TaskLedger.open(join(root,'tasks.sqlite'),{role:'planner',nodeId:'planner'});
  const serverStore=new RecoveryStore(join(root,'server.sqlite')), clientStore=new RecoveryStore(join(root,'client.sqlite'));
  const keys=generateKeyPairSync('ed25519');
  const peer={keyId:'test-peer',nodeId:'worker',publicKey:keys.publicKey,audience:'planner',operations:['listWork','claim','markRunning','bindSession','renew','submit','getRun'],workspaces:['workspace'],capabilities:['read']};
  const gateway=new RemoteGateway({role:'planner',nodeId:'planner',ledger,store:serverStore,verifier:new IdentityVerifier({audience:'planner',peers:[peer]})});
  let seenAccess;
  const handle=httpHandler(gateway);
  const tls=https.createServer({key:readFileSync(key),cert:readFileSync(cert)},(req,res)=>{seenAccess=[req.headers['cf-access-client-id'],req.headers['cf-access-client-secret']];void handle(req,res);});
  const plain=http.createServer(httpHandler(gateway));
  let client;
  try {
    ledger.registerWorkspace('workspace',{workspaceId:'workspace',nodeId:'worker',path:root,label:'Disposable fixture',state:'ready',createdAt:new Date().toISOString()});
    ledger.registerNode('node',{nodeId:'worker',roles:['executor'],capabilities:['read'],models:[{provider:'fixture',model:'fixture',reasoningEfforts:[]}],workspaceIds:['workspace'],enabled:true,lastSeenAt:new Date().toISOString()});
    const task=ledger.createTask('task',{title:'Actual TLS fixture',workspaceId:'workspace'}).value;
    const run=ledger.createRun('run',{taskId:task.taskId,route:{nodeId:'worker',provider:'fixture',model:'fixture',requiredCapabilities:['read'],workspaceId:'workspace'}}).value;
    const endpoint=`https://127.0.0.1:${await listen(tls)}/commands`;
    await assert.rejects(tlsFetch(undefined)(endpoint,{method:'POST',body:'{}'}),/self-signed|certificate/i);
    const response=await fetch(`http://127.0.0.1:${await listen(plain)}/commands`,{method:'POST',headers:{'content-type':'application/json','x-forwarded-proto':'https'},body:'{}'});
    assert.equal(response.status,403);assert.equal((await response.json()).error,'TLS_REQUIRED');
    client=new RemoteClient({endpoint,nodeId:'worker',keyId:peer.keyId,audience:'planner',privateKey:keys.privateKey,store:clientStore,cloudflareAccess:{origin:new URL(endpoint).origin,clientId:'fixture-id',clientSecret:'fixture-secret'},fetch:tlsFetch(readFileSync(cert))});
    const remote=new RemoteLedgerClient(client,'worker');
    assert.equal((await remote.pendingRuns('worker')).length,1);
    const claimed=await remote.claim('claim',{runId:run.runId,nodeId:'worker',ttlMs:60000});
    const lease={runId:run.runId,attemptId:claimed.value.attempt.attemptId,nodeId:'worker',fence:claimed.value.attempt.fence,executionId:'tls-fixture-execution'};
    await remote.markRunning('start',lease);await remote.bindSession('session',{...lease,sessionId:'tls-fixture-session'});
    await remote.renew('renew',{...lease,ttlMs:60000});
    await remote.submit('result',{...lease,outcome:'success',summary:'Actual authenticated TLS result',report:{title:'Fixture',body:'No live model or user task involved'}});
    assert.equal((await remote.getRun(run.runId)).state,'succeeded');
    assert.equal(ledger.history(task.taskId).reports.length,1);
    assert.deepEqual(seenAccess,['fixture-id','fixture-secret']);
  } finally {
    await client?.dispose();await gateway.dispose();await close(tls);await close(plain);
    clientStore.close();serverStore.close();ledger.close();rmSync(root,{recursive:true,force:true});
  }
});

test('dedicated signed loopback ingress grants no Web access and keeps signature, audience and operation fences', async () => {
  const root=mkdtempSync(join(tmpdir(),'dsh-signed-ingress-'));
  const ledger=TaskLedger.open(join(root,'tasks.sqlite'),{role:'planner',nodeId:'planner'});
  const store=new RecoveryStore(join(root,'server.sqlite'));
  const keys=generateKeyPairSync('ed25519');
  const peer={keyId:'worker-key',nodeId:'worker',publicKey:keys.publicKey,audience:'planner',operations:['listWork'],workspaces:[],capabilities:[]};
  const gateway=new RemoteGateway({role:'planner',nodeId:'planner',ledger,store,verifier:new IdentityVerifier({audience:'planner',peers:[peer]})});
  const reservation=http.createServer();const port=await listen(reservation);await close(reservation);
  let carrier;
  const send=(path,body,headers={})=>new Promise((resolve,reject)=>{
    const req=http.request({host:'127.0.0.1',port,path,method:'POST',headers:{host:'nodes.example.test','content-type':'application/json',...headers}},res=>{let data='';res.on('data',c=>data+=c);res.on('end',()=>resolve({status:res.statusCode,body:data}));});req.on('error',reject);req.end(body);
  });
  let sequence=0;
  const command=(overrides={})=>signEnvelope({version:1,keyId:'worker-key',nodeId:'worker',audience:'planner',commandId:`command-${++sequence}`,nonce:`nonce-${sequence}`,sequence,issuedAt:Date.now(),expiresAt:Date.now()+30000,operation:'listWork',payload:{},...overrides},keys.privateKey);
  try {
    await assert.rejects(startSignedLoopbackCarrier(gateway,{port,host:'nodes.example.test/path',routePath:'/commands'}),/INVALID_INGRESS_HOST/);
    carrier=await startSignedLoopbackCarrier(gateway,{port,host:'nodes.example.test',routePath:'/commands'});
    assert.equal(carrier.server.address().address,'127.0.0.1');
    for(const path of ['/','/api','/plugins/client.js','/commands?query=1']) assert.equal((await send(path,'{}')).status,404);
    assert.equal((await send('/commands','{}',{host:'web.example.test'})).status,403);
    assert.equal((await send('/commands','{}',{origin:'https://nodes.example.test'})).status,403);
    assert.equal((await send('/commands','{}',{'cf-access-authenticated-user-email':'owner@example.test'})).status,400);
    const valid=command();const changed={...valid,payload:{spoofed:true}};
    assert.equal((await send('/commands',JSON.stringify(changed))).status,401);
    assert.equal((await send('/commands',JSON.stringify(command({audience:'wrong'})))).status,403);
    assert.equal((await send('/commands',JSON.stringify(command({operation:'nodeStatus'})))).status,403);
    const accepted=command();
    assert.equal((await send('/commands',JSON.stringify(accepted))).status,200);
    assert.equal((await send('/commands',JSON.stringify(accepted))).status,409);
  } finally {await carrier?.close();await gateway.dispose();store.close();ledger.close();rmSync(root,{recursive:true,force:true});}
});

test('Cloudflare service identity supplements signatures and cannot travel over HTTP or trusted-network', async () => {
  const root=mkdtempSync(join(tmpdir(),'dsh-access-client-'));
  const store=new RecoveryStore(join(root,'client.sqlite')), keys=generateKeyPairSync('ed25519');
  const base={endpoint:'https://nodes.example.test/commands',nodeId:'worker',audience:'planner',keyId:'worker-key',privateKey:keys.privateKey,store,cloudflareAccess:{origin:'https://nodes.example.test',clientId:'fixture-id',clientSecret:'fixture-secret'}};
  let client;
  try {
    assert.throws(()=>new RemoteClient({...base,endpoint:'http://127.0.0.1:3086/commands',allowLoopbackHttp:true}),/ACCESS_REQUIRES_HTTPS/);
    assert.throws(()=>new RemoteClient({...base,authMode:'trusted-network'}),/AUTH_CONFIG_CONFLICT/);
    assert.throws(()=>new RemoteClient({...base,cloudflareAccess:{...base.cloudflareAccess,clientId:''}}),/INVALID_ACCESS_CREDENTIALS/);
    assert.throws(()=>new RemoteClient({...base,endpoint:'https://other.example.test/commands'}),/ACCESS_ORIGIN_DENIED/);
    client=new RemoteClient({...base,fetch:async(url,options)=>{
      assert.equal(String(url),'https://nodes.example.test/commands');
      assert.equal(options.headers['CF-Access-Client-Id'],'fixture-id');
      assert.equal(options.headers['CF-Access-Client-Secret'],'fixture-secret');
      assert.equal(options.redirect,'error');assert.equal(options.credentials,'omit');
      const body=JSON.parse(options.body);assert.equal(body.nodeId,'worker');assert.ok(body.signature);assert.equal(body.clientSecret,undefined);
      return new Response(JSON.stringify({commandId:body.commandId,state:'done',acceptedAt:Date.now(),result:[]}));
    }});
    assert.equal((await client.send('listWork','fixture',{})).state,'done');
  } finally {await client?.dispose();store.close();rmSync(root,{recursive:true,force:true});}
});
