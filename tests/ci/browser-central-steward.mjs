import assert from 'node:assert/strict';
import {join} from 'node:path';
import {generateKeyPairSync} from 'node:crypto';
import http from 'node:http';
import {startHost} from './browser-native-project.mjs';
import {createNativeHarness} from '../dsh/native-harness.mjs';
import {RemoteGateway,RecoveryStore,IdentityVerifier,httpHandler} from '../../packages/task-system/dist/remote/api.js';
import {invokeStewardRemote} from '../../packages/task-system/dist/steward-remote.js';
import * as remotePlugin from '../../packages/task-system/dist/remote/index.js';

export async function testCentralSteward(browser,{output}={}) {
 const central=await createNativeHarness({config:{role:'both',nodeId:'central',projectAgentOptions:{provider:'test-offline',model:'script'}},script:['CENTRAL_WEB_HISTORY','SAME_CENTRAL_CONTEXT_REPLY']});
 const s=central.ctx.taskSystem.steward;
 const local=await startHost();
 const keys=generateKeyPairSync('ed25519'),store=new RecoveryStore(join(central.dir,'browser-bridge.sqlite'));
 const peer={keyId:'mbp',nodeId:'MBP',publicKey:keys.publicKey,audience:'central',operations:['steward'],workspaces:[],capabilities:['steward:main']};
 const gateway=new RemoteGateway({role:'both',nodeId:'central',ledger:central.ledger,store,verifier:new IdentityVerifier({audience:'central',peers:[peer]}),steward:(method,args,node)=>invokeStewardRemote(s,method,args,node)});
 const server=http.createServer(httpHandler(gateway,{allowLoopbackHttp:true}));await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const before=process.env.DSH_CENTRAL_BROWSER_KEY;process.env.DSH_CENTRAL_BROWSER_KEY=keys.privateKey.export({format:'pem',type:'pkcs8'});
 const context=await browser.newContext({viewport:{width:1280,height:960},locale:'zh-CN'}),page=await context.newPage();
 page.setDefaultTimeout(12000);const errors=[];page.on('pageerror',e=>errors.push(e.message));
 let remote;
 try {
  await s.send({conversationId:'main',commandId:'browser-web-first',text:'WEB_CENTRAL_FIRST',target:{kind:'personal'}});
  for(let n=0;n<200;n++){const v=await s.reconcile({conversationId:'main',commandId:'browser-web-first'});if(v.commandMessage?.state.kind==='completed')break;await new Promise(r=>setTimeout(r,10));}
  Object.assign(local.ctx.taskSystem.config,{centralMode:'remote',role:'executor',nodeId:'MBP'});
  const config=remotePlugin.Config({role:'executor',centralMode:'remote',executionEnabled:false,nodeId:'MBP',statePath:join(local.directory,'central-bridge.sqlite'),authMode:'ed25519',exposeHttp:false,allowLoopbackHttp:true,pollIntervalMs:0,coordinator:{authMode:'ed25519',endpoint:`http://127.0.0.1:${server.address().port}/dsh-task/v1/commands`,audience:'central',keyId:'mbp',privateKeyEnv:'DSH_CENTRAL_BROWSER_KEY'}});config.executionLimits=config.executionLimits?.get?.()??config.executionLimits;
  remote=await local.ctx.plugin(remotePlugin,config);await remote.await();
  await page.goto(local.url);await page.waitForFunction(()=>!document.querySelector('[data-dsh-boot]'));
  const preview=page.getByRole('dialog',{name:'预览版说明',exact:true});if(await preview.isVisible())await preview.getByRole('button',{name:'继续',exact:true}).click();
  await page.getByRole('button',{name:'管家',exact:true}).click();
  const panel=page.getByRole('region',{name:'管家对话',exact:true});await panel.getByText('CENTRAL_WEB_HISTORY',{exact:true}).waitFor();
  await panel.getByText(/已连接中央管家/).waitFor();
  await panel.getByRole('combobox',{name:'本条对话对象'}).selectOption('personal');
  await panel.getByRole('textbox',{name:'消息'}).fill('MBP_BROWSER_CONTINUE');
  await panel.getByRole('button',{name:'发送',exact:true}).click();
  await panel.getByText('SAME_CENTRAL_CONTEXT_REPLY',{exact:true}).waitFor();
  const user=s.store.messages('main').find(row=>row.text==='MBP_BROWSER_CONTINUE');assert.equal(user.originNodeId,'MBP');
  assert.match(JSON.stringify(central.adapter.requests.at(-1).messages),/WEB_CENTRAL_FIRST/);
  assert.equal(local.ctx.taskSystem.steward.store.messages('main').length,0);
  await page.reload();await page.waitForFunction(()=>!document.querySelector('[data-dsh-boot]'));await page.getByRole('button',{name:'管家',exact:true}).click();
  await panel.getByText('SAME_CENTRAL_CONTEXT_REPLY',{exact:true}).waitFor();
  const assistantMsg=panel.locator('.steward-message[data-role="assistant"]').last();
  const headerStrip=assistantMsg.locator('.steward-header-strip');
  const bodyBlock=assistantMsg.locator('.steward-bubble-assistant');
  const [stripBox,bodyBox]=await Promise.all([headerStrip.boundingBox(),bodyBlock.boundingBox()]);
  assert.ok(stripBox&&bodyBox,'Header strip and assistant body render');
  assert.ok(stripBox.height<=28,`Collapsed topic/ref strip must stay single-line, got ${stripBox.height}px`);
  assert.ok(stripBox.y+stripBox.height<=bodyBox.y+4,'Header strip must sit above and separated from message body');
  await headerStrip.click();
  assert.equal(await headerStrip.getAttribute('aria-expanded'),'true');
  await assistantMsg.locator('.steward-header-detail').getByText('MBP_BROWSER_CONTINUE',{exact:true}).waitFor();
  if(output)await page.screenshot({path:join(output,'central-steward-expanded-ref.png'),fullPage:true});
  await headerStrip.click();
  assert.equal(await headerStrip.getAttribute('aria-expanded'),'false');
  await bodyBlock.click({button:'right'});
  const menu=page.getByRole('menu',{name:'消息操作',exact:true});
  await menu.waitFor();
  if(output)await page.screenshot({path:join(output,'central-steward-context-menu.png'),fullPage:true});
  await menu.getByRole('menuitem',{name:'回复',exact:true}).click();
  const refChip=panel.locator('.steward-composer-dock .steward-context-chip');
  await refChip.waitFor();
  assert.equal(await refChip.locator('.steward-context-chip-toggle').getAttribute('aria-expanded'),'false');
  await refChip.getByRole('button',{name:'取消回复',exact:true}).click();
  assert.equal(await refChip.count(),0);
  if(output)await page.screenshot({path:join(output,'central-steward-mbp-shared.png'),fullPage:true});
  assert.deepEqual(errors,[]);
 }finally{await context.close();await remote?.dispose();await local.close();await gateway.dispose();await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});store.close();await central.dispose();if(before===undefined)delete process.env.DSH_CENTRAL_BROWSER_KEY;else process.env.DSH_CENTRAL_BROWSER_KEY=before;}
}
