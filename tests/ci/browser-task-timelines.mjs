import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {TaskLedger} from '../../packages/task-system/dist/ledger.js';
import {ProjectRuntime} from '../../packages/task-system/dist/project-runtime.js';
import {Workbench} from '../../packages/task-system/dist/workbench.js';
import {ExecutorDemandReads} from '../../packages/task-system/dist/remote/executor-reads.js';
import {demandReadMethods} from '../../packages/task-system/dist/demand-reads.js';

export async function testTaskTimelines(browser,{output}={}){
 const dir=mkdtempSync(join(tmpdir(),'task-timeline-browser-')),ledger=TaskLedger.open(join(dir,'tasks.sqlite'),{nodeId:'local'}),runtime=new ProjectRuntime({get:()=>undefined},ledger,'local','both'),db=ledger.managementDatabase(),workbench=new Workbench(ledger),calls=[];
 workbench.manage('timeline-project','create_project',{projectId:'timeline-project',title:'会话时间线项目',goal:'复核任务所关联的真实会话'});
 workbench.manage('timeline-backlog','create_backlog',{backlogId:'timeline-backlog',projectId:'timeline-project',title:'项目任务'});
 const task=(id,title)=>{const t=ledger.createTask(id,{title,description:'Disposable timeline browser fixture'}).value;workbench.manage('link-'+id,'link_backlog_task',{backlogId:'timeline-backlog',taskId:t.taskId});return t;};
 const single=task('single','单会话任务'),multi=task('multi','多会话任务'),empty=task('empty','尚无会话任务');
 const seed=(task,id,node,session,{external=false}={})=>{
  const time=`2026-10-${String(id+1).padStart(2,'0')}T01:00:00Z`,runId=task.taskId+'-run-'+id,attemptId=runId+'-attempt';
  const run={runId,taskId:task.taskId,state:'succeeded',configuration:{},createdAt:time,updatedAt:time,sessionIds:[],route:{nodeId:node,provider:'fixture',model:'offline',requiredCapabilities:[],...(external?{backend:'codex'}:{})}};
  const attempt={attemptId,taskId:task.taskId,runId,nodeId:node,sessionId:session,fence:1,state:'settled',leaseExpiresAt:time,createdAt:time,updatedAt:time};
  db.prepare("INSERT INTO entities(kind,id,parent,state,data) VALUES('run',?,?,?,?)").run(runId,task.taskId,run.state,JSON.stringify(run));db.prepare("INSERT INTO entities(kind,id,parent,state,data) VALUES('attempt',?,?,?,?)").run(attemptId,runId,attempt.state,JSON.stringify(attempt));
  ledger.appendReport('report-'+runId,{taskId:task.taskId,runId,sessionId:session,title:'报告 '+id,body:'会话归属验证报告 '+id});return runId;
 };
 for(let i=0;i<8;i++)seed(single,i,'local','single-session');
 const multiRuns=[];for(let i=0;i<23;i++)multiRuns.push(seed(multi,i,i===1?'remote-node':'local','multi-session-'+i,{external:i===2}));
 const executor=new ExecutorDemandReads({ledger,nodeId:'local',queue:()=>({revision:'fixture',records:[]}),pending:()=>[],pendingDetail:()=>undefined,decorate:row=>row,decorateClaim:row=>row,context:()=>({queueObservedAt:null,pollState:'ready',connection:null,heartbeat:null})});
 const read=(method,input)=>{for(let i=0;i<100;i++){try{return input?.view==='executor'?executor.read(method,input):runtime.demandRead(method,input,{kind:'planner'});}catch(error){if(error.code!=='READ_MODEL_UPDATING')throw error;}}throw Error('Read model did not converge');};
 const html=readFileSync(new URL('../../packages/task-system/dist/project-page.html',import.meta.url),'utf8');
 const server=createServer(async(req,res)=>{
  if(req.url==='/page'){res.setHeader('content-type','text/html; charset=utf-8');res.end(html);return;}
  if(req.url==='/rpc'){
   try{let body='';for await(const chunk of req)body+=chunk;const {method,input}=JSON.parse(body);calls.push({method,input});let value;
    if(method==='projectOpenTaskTimeline'){read('taskSessionAccess',{view:input.view,taskId:input.taskId,nodeId:input.nodeId,sessionId:input.sessionId});value={opened:false,message:'当前宿主未提供已启用的官方 Timeline。请在插件中检查。'};}
    else if(method==='projectCancelTaskTimeline')value={cancelled:true};else{assert.ok(demandReadMethods.includes(method));value=read(method,input);}
    res.setHeader('content-type','application/json');res.end(JSON.stringify({value}));
   }catch(error){res.setHeader('content-type','application/json');res.end(JSON.stringify({error:error.message,errorCode:error.code}));}return;
  }
  res.setHeader('content-type','text/html; charset=utf-8');res.end(`<!doctype html><html><body style="margin:0"><iframe title="任务时间线" src="/page" style="border:0;width:100vw;height:100dvh"></iframe><script>addEventListener('message',async event=>{const x=event.data;if(x?.channel!=='dsh-project-runtime')return;if(x.method==='ready'){event.source.postMessage({channel:x.channel,method:'active',input:{active:true,generation:1}},'*');return;}if(!x.id)return;const response=await fetch('/rpc',{method:'POST',body:JSON.stringify({method:x.method,input:x.input})});event.source.postMessage({channel:x.channel,id:x.id,...await response.json()},location.origin);});</script></body></html>`);
 });
 const context=await browser.newContext({viewport:{width:1280,height:1000},locale:'zh-CN'}),page=await context.newPage(),errors=[];page.setDefaultTimeout(10000);page.on('pageerror',error=>errors.push(error.message));
 try{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));await page.goto(`http://127.0.0.1:${server.address().port}/`);const frame=page.frameLocator('iframe');
  await frame.getByRole('button',{name:'项目',exact:true}).click();await frame.locator('[data-action="project"][data-id="timeline-project"]').click();await frame.getByRole('heading',{name:'任务',exact:true}).waitFor();
  await frame.locator(`[data-action="task-timeline"][data-id="${single.taskId}"]`).click();const dialog=frame.getByRole('dialog');await dialog.getByText('此任务只有一个会话，直接使用该会话的官方 Timeline。',{exact:true}).waitFor();await dialog.getByText(/当前宿主未提供已启用/).waitFor();
  assert.equal(calls.filter(call=>call.method==='projectOpenTaskTimeline').length,1);assert.equal(calls.filter(call=>call.method==='projectOpenTaskTimeline')[0].input.sessionId,'single-session');assert.equal(await dialog.getByText(/任务时间线 ·/).count(),0);
  await dialog.getByRole('button',{name:'关闭详情',exact:true}).click();await frame.locator(`[data-action="task-timeline"][data-id="${multi.taskId}"]`).click();await dialog.getByRole('heading',{name:'任务时间线 · 23 个会话',exact:true}).waitFor();
  const assertTaskGroups=async()=>{const groups=await dialog.locator('[data-detail-group]').evaluateAll(els=>els.map(el=>el.dataset.detailGroup));assert.deepEqual(groups,['result','timeline','related','technical']);assert.equal(await dialog.locator('.task-path').count(),0);assert.equal(await dialog.locator('.session-actions>.hint').count(),0);};
  await assertTaskGroups();
  await dialog.getByText(/请在 remote-node 的 DSH 中打开此会话/).waitFor();await dialog.getByText(/此会话来自外部载体/).waitFor();assert.equal(await dialog.locator('.task-timeline-item').count(),20);assert.equal(await dialog.locator('[data-action="task-session-timeline"]').count(),18);
  await dialog.locator('[data-action="task-sessions-page"]').last().click();await dialog.locator('[data-task-timeline]').getByText('会话 multi-session-22',{exact:true}).waitFor();await dialog.locator(`[data-task-timeline] [data-action="schedule-run"][data-id="${multiRuns[22]}"]`).click();await dialog.getByRole('heading',{name:'本次执行结果',exact:true}).waitFor();await dialog.getByRole('button',{name:'关闭详情',exact:true}).click();await dialog.locator('[data-task-timeline]').getByText('会话 multi-session-22',{exact:true}).waitFor();
  await dialog.locator('.modal-body').evaluate(el=>el.scrollTop=0);
  for(const width of [1280,390]){await page.setViewportSize({width,height:900});for(const theme of ['light','dark']){await frame.locator('html').evaluate((el,theme)=>el.dataset.theme=theme,theme);assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1));await dialog.locator('.modal-body').evaluate(el=>el.scrollTop=0);if(output)await page.screenshot({path:join(output,`task-result-${width}-${theme}.png`),fullPage:true,animations:'disabled'});
   await dialog.locator('.session-timeline-card').first().scrollIntoViewIfNeeded();
   const layout=await dialog.locator('.session-timeline-card').first().evaluate(card=>{const style=getComputedStyle(card),buttons=[...card.querySelectorAll('.session-actions>.btn')].map(el=>({height:el.getBoundingClientRect().height,width:el.getBoundingClientRect().width})),heading=card.closest('[data-detail-group]').querySelector('.detail-group-title'),title=getComputedStyle(heading),marker=getComputedStyle(heading,':before');return{padding:style.padding,buttons,background:title.backgroundColor,marker:marker.backgroundColor};});
   assert.equal(layout.padding,'16px');assert.equal(layout.background,'rgba(0, 0, 0, 0)');assert.notEqual(layout.marker,'rgba(0, 0, 0, 0)');assert.ok(layout.buttons.every(button=>button.height>=44));assert.ok(Math.max(...layout.buttons.map(button=>button.height))-Math.min(...layout.buttons.map(button=>button.height))<=1);assert.ok(Math.max(...layout.buttons.map(button=>button.width))-Math.min(...layout.buttons.map(button=>button.width))<=1);
   if(output)await page.screenshot({path:join(output,`task-sessions-${width}-${theme}.png`),fullPage:true,animations:'disabled'});}}
  await dialog.getByRole('button',{name:'关闭详情',exact:true}).click();await frame.locator(`[data-action="task-timeline"][data-id="${empty.taskId}"]`).click();await dialog.getByText(/尚无已关联的会话/).waitFor();await assertTaskGroups();assert.equal(await dialog.locator('[data-task-timeline]').getByText('会话 multi-session-22',{exact:true}).count(),0);await dialog.getByRole('button',{name:'关闭详情',exact:true}).click();
  assert.equal(await frame.getByRole('heading',{name:'项目概览',exact:true}).count(),1);const switchAt=calls.length;await frame.getByRole('button',{name:'本机活动',exact:true}).click();await frame.locator('[data-action="task-view"][data-id="executor"][aria-pressed="true"]').waitFor();assert.equal(calls.slice(switchAt).filter(call=>call.input?.view==='executor'&&call.method==='projectDetail').length,0);assert.equal(calls.slice(switchAt).find(call=>call.method==='taskBoard')?.input.project.kind,'all');await frame.locator(`[data-action="task"][data-id="${multi.taskId}"]`).first().click();await dialog.getByRole('heading',{name:'任务时间线 · 22 个会话',exact:true}).waitFor();await assertTaskGroups();assert.equal(await dialog.locator('[data-action="task-retry"]').count(),0);assert.equal(await dialog.getByText(/remote-node/).count(),0);
  assert.deepEqual(errors,[]);return {singleSessionDirect:true,fullHistoryCount:23,sessionPageSize:20,sessionIdentityScoped:true,disabledPluginFallback:true,remoteDeviceGuidance:true,externalCarrierGuidance:true,recordReturn:true,emptyTask:true,executorReadOnly:true,projectToLocalActivity:true,resultsBeforeTimeline:true,unifiedSessionActions:true,sectionTitleMarker:true,viewports:[1280,390]};
 }catch(error){if(output)await page.screenshot({path:join(output,'task-timeline-failure.png'),fullPage:true,animations:'disabled'}).catch(()=>{});throw error;}
 finally{await context.close();await new Promise(resolve=>server.close(resolve));executor.close();ledger.close();rmSync(dir,{recursive:true,force:true});}
}
