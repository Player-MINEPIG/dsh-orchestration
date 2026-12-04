import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

assert.ok(Number(process.versions.node.split('.')[0]) >= 24, 'Node 24 is required');
const runtime=resolve(process.argv[2]);
const require=createRequire(join(runtime,'package.json'));
assert.equal(JSON.parse(readFileSync(require.resolve('@deepseek-ai/dsh/package.json'))).version,'0.2.3-alpha.3');
const directory=mkdtempSync(join(tmpdir(),'dsh-cloudflare-web-'));
for(const key of Object.keys(process.env)) if(/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH/i.test(key)) delete process.env[key];
process.env.DSH_HOME=join(directory,'home');process.env.DSH_AGENTS_HOME=join(directory,'agents');process.env.DSH_TELEMETRY_DISABLED='1';
const {initializeProfileFromDefault,runProfile}=await import(pathToFileURL(require.resolve('@deepseek-ai/dsh/profile-boot')));
const {createLaunchEnvironmentSnapshot}=await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-launch-environment')));
const profile='cloudflare-web-fixture',publicHost='web.example.test';
initializeProfileFromDefault(profile,'web',process.env.DSH_HOME);
writeFileSync(join(process.env.DSH_HOME,'profiles',profile,'cordis.patch.yml'),JSON.stringify([
  {id:'webserver',config:{host:'127.0.0.1',port:0,compression:'none'}},
  {id:'web-runtime',config:{openBrowser:false,printUrl:false,publicUrl:`https://${publicHost}/`}},
  {id:'connection',config:{trustedHosts:[publicHost]}},
  {id:'session-title-llm',disabled:true},
]));
let ctx;
try {
  ({ctx}=await runProfile({profile,patchFiles:[],args:['--no-open'],environment:createLaunchEnvironmentSnapshot([{source:'process',values:{...process.env}}])}));
  const port=ctx.webServer.port;
  const request=(path,headers={})=>new Promise((resolve,reject)=>{
    const req=http.get({host:'127.0.0.1',port,path,headers:{host:publicHost,...headers}},res=>{let body='';res.on('data',c=>body+=c);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body}));});req.on('error',reject);
  });
  const entry=base=>{const entries=[];ctx.emit(ctx.webServer,'webserver/entry-url',base,entries);return new URL(entries.find(row=>row.open).url);};
  const login=async(base,host)=>{
    const url=entry(base),response=await request(url.pathname+url.search,{host});
    assert.equal(response.status,303);assert.ok(response.headers['set-cookie']);
    return response.headers['set-cookie'].map(value=>value.split(';')[0]).join('; ');
  };
  const websocket=headers=>new Promise((resolve,reject)=>{
    const req=http.get({host:'127.0.0.1',port,path:'/api/remote.mux',headers:{host:publicHost,connection:'Upgrade',upgrade:'websocket','sec-websocket-version':'13','sec-websocket-key':randomBytes(16).toString('base64'),...headers}});
    req.on('upgrade',(res,socket)=>{socket.destroy();resolve(res.statusCode);});
    req.on('response',res=>{res.resume();resolve(res.statusCode);});req.on('error',reject);
  });
  const anonymous=await request('/');
  assert.ok([200,401].includes(anonymous.status));
  assert.equal(await websocket({origin:`https://${publicHost}`}),401);
  const cookie=await login(`https://${publicHost}/`,publicHost);
  assert.equal((await request('/',{cookie})).status,200);
  assert.equal(await websocket({cookie,origin:`https://${publicHost}`}),101);
  assert.equal(await websocket({cookie,origin:'https://other.example.test'}),403);
  assert.equal(await websocket({cookie,origin:`https://${publicHost}`,'sec-fetch-site':'cross-site'}),403);
  assert.equal(await websocket({cookie,host:'other.example.test'}),403);
  assert.equal(await websocket({cookie,origin:`https://${publicHost}`}),101);
  const privateHost=`127.0.0.1:${port}`;
  const privateCookie=await login(`http://${privateHost}/`,privateHost);
  assert.equal((await request('/',{host:privateHost,cookie:privateCookie})).status,200);
  assert.equal(await websocket({host:privateHost,cookie:privateCookie,origin:`http://${privateHost}`}),101);
  assert.equal(await websocket({host:privateHost,cookie,origin:`http://${privateHost}`}),401);
  process.stdout.write(JSON.stringify({ok:true,runtime:'0.2.3-alpha.3',publicAuthentication:true,publicWebsocket:true,hostOriginDenials:true,reconnect:true,privateAuthentication:true,privateWebsocket:true,authorityBoundCookies:true,externalNetwork:false})+'\n');
} finally {await ctx?.fiber.dispose();rmSync(directory,{recursive:true,force:true});}
