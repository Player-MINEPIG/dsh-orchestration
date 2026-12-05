import markdownit from 'markdown-it';
import {demandPageBridge} from './demand-page-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { TaskPluginSettings } from '../dist/settings.js';
import { TaskError } from '../dist/ledger.js';

const service = task => Object.assign(Object.create(TaskPluginSettings.prototype), {ctx: {get: key => key === 'taskSystem' ? {ledger:{snapshot:()=>({tasks:[],runs:[],reports:[],attempts:[]})},...task} : undefined}});
test('project RPC distinguishes executor role, unavailable planner service and business failures', async () => {
  const executor = service({config: {role: 'executor'}});
  const roleError = error => error.isDSHRemoteError === true && error.code === 'task/project' && error.details.reason === 'PLANNER_REQUIRED';
  assert.equal((await executor.projectSnapshot()).viewContext.scope,'local');
  await assert.rejects(executor.createProject({commandId: 'no-grant', title: 'test', goal: 'test'}), roleError);
  await assert.rejects(service({config:{role:'planner'}}).projectSnapshot(), error => error.details.reason === 'PROJECT_UNAVAILABLE');
  const snapshot = {projects:[],tasks:[]};
  assert.deepEqual(await service({config:{role:'planner'},projects:{snapshot:()=>snapshot}}).projectSnapshot(), {...snapshot,viewCapabilities:{planner:true,executor:true}});
  await assert.rejects(service({config:{role:'both'},projects:{create:async()=>{throw new TaskError('CONFLICT','PRIVATE PATH MUST NOT LEAK');}}}).createProject({commandId:'conflict',title:'test',goal:'test'}),error=>error.code==='task/project'&&error.details.reason==='CONFLICT'&&!error.message.includes('PRIVATE PATH'));
});

function page() {
  const html=readFileSync(new URL('../src/project-page.html',import.meta.url),'utf8');
  const source=html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const elements=new Map(),requests=[],events={},documentEvents={},root={dataset:{}}; let sequence=0;
  let demand;const parent={postMessage:request=>{if(demand)demand.send(request);else if(request.id)requests.push(request);}};
  const context=vm.createContext({markdownit,atob,structuredClone,console,Date,Map,Set,URL,innerWidth:1200,MutationObserver:class{observe(){}disconnect(){}},matchMedia:()=>({matches:false,addEventListener(){},removeEventListener(){}}),crypto:{randomUUID:()=>String(++sequence)},parent,window:{addEventListener:(name,listener)=>events[name]=((previous)=>event=>{previous?.(event);listener(event);})(events[name])},document:{documentElement:root,title:'',activeElement:{tagName:'BODY'},querySelector:()=>null,querySelectorAll:()=>[],addEventListener:(name,listener)=>documentEvents[name]=((previous)=>event=>{previous?.(event);listener(event);})(documentEvents[name]),getElementById(id){if(!elements.has(id))elements.set(id,{innerHTML:'',hidden:true,dataset:{},setAttribute(){},removeAttribute(){},focus(){}});return elements.get(id);}},setTimeout:()=>1,clearTimeout:()=>{},clearInterval:()=>{},setInterval:()=>1});
  vm.runInContext(source,context);demand=demandPageBridge(requests,data=>events.message({source:parent,data:{channel:'dsh-project-runtime',...data}}));events.message({source:parent,data:{channel:'dsh-project-runtime',method:'active',input:{active:true,generation:1}}});
  vm.runInContext('patchHtml = (root, html) => { root.innerHTML = html; };',context);
  return {requests,context,elements,documentEvents,seed:value=>demand.seed(value),action:(a,id)=>demand.action(a,()=>vm.runInContext('actions('+JSON.stringify(a)+','+JSON.stringify(id)+')',context)),overlay:()=>elements.get('overlays').innerHTML,theme:(source,input)=>events.message({source:source==='parent'?parent:{},data:{channel:'dsh-project-runtime',method:'theme',input}}),root,content:()=>elements.get('app').innerHTML,async answer(response){await demand.answer(response);},async retry(){await vm.runInContext("actions('reload')",context);},startRetry(){return demand.manual(()=>vm.runInContext("actions('reload')",context));},startPoll(){return demand.manual(()=>vm.runInContext('poll()',context));}};
}
const snapshot={projects:[],tasks:[],settings:{root:null,revision:0},nodes:[]};
test('offline page offers local activity without false zero task counts or repeated role requests', async () => {
  const p=page();assert.match(p.content(),/正在读取/);assert.doesNotMatch(p.content(),/暂无任务|task-filter-groups|kanban-col/);
  await p.answer({error:'当前节点为执行端，项目任务中心需要调度端身份。',errorCode:'PLANNER_REQUIRED'});
  assert.match(p.content(),/项目任务中心暂不可用/);assert.match(p.content(),/本机活动/);assert.doesNotMatch(p.content(),/暂无任务|task-filter-groups|kanban-col/);
  await p.startPoll();assert.equal(p.requests.length,0);
  const retry=p.startRetry();assert.equal(p.requests.length,1);await p.answer({value:snapshot});await retry;
  assert.match(p.content(),/task-filter-groups/);assert.doesNotMatch(p.content(),/项目任务中心暂不可用/);
});
test('initial read failure and stale real data stay distinct and clear after recovery', async () => {
  const p=page();await p.answer({error:'服务内部错误',errorCode:'gateway/internal'});
  assert.match(p.content(),/数据尚未读取成功/);assert.doesNotMatch(p.content(),/task-filter-groups/);
  let pending=p.startRetry();await p.answer({value:snapshot});await pending;
  pending=p.startPoll();await p.answer({error:'连接中断',errorCode:'gateway/disconnected'});await pending;
  assert.match(p.content(),/保留上次/);assert.match(p.content(),/task-filter-groups/);
  pending=p.startPoll();await p.answer({value:snapshot});await pending;
  assert.doesNotMatch(p.content(),/保留上次|连接中断/);
});

test('project theme changes keep task data and pending requests, and ignore messages from other sources', async () => {
  const p=page();
  p.theme('other','dark'); assert.equal(p.root.dataset.theme,undefined);
  p.theme('parent','light'); assert.equal(p.root.dataset.theme,'light');
  assert.equal(p.requests.length,1);
  await p.answer({value:snapshot}); const content=p.content();
  p.theme('parent','dark'); assert.equal(p.root.dataset.theme,'dark');
  p.theme('parent','invalid'); assert.equal(p.root.dataset.theme,'dark');
  assert.equal(p.content(),content); assert.equal(p.requests.length,0);
});


test('legacy task detail exposes temporary conversation and visible disabled retry reasons, returning to the original task filter',async()=>{
 const p=page(),task={id:'legacy-task',project:'unassigned',title:'Legacy task',description:'Existing task',status:'error',nativeState:'waiting',canRetry:true,run:'old-run',runState:'failed',recommendation:[],candidateChecks:[]};
 await p.answer({value:{...snapshot,tasks:[task]}});await p.action('filter','error');await p.action('task',task.id);
 assert.match(p.overlay(),/临时任务对话/);assert.match(p.overlay(),/重新执行/);
 const open=p.action('task-chat',task.id);assert.equal(p.requests[0].method,'taskConversation');assert.equal(p.requests[0].input.taskId,task.id);
 await p.answer({value:{taskId:task.id,projectId:null,workspace:'/planner/temporary-tasks/task-1',generation:1,messages:[],turns:[],sessions:[]}});await open;
 assert.match(p.content(),/临时任务规划/);assert.match(p.content(),/返回上一位置/);assert.doesNotMatch(p.content(),/整理并继续/);
 await p.action('home');assert.equal(vm.runInContext('state.filter',p.context),'error');assert.equal(vm.runInContext('state.view',p.context),'hub');
 p.seed({...snapshot,tasks:[{...task,canRetry:false,retryDisabledReason:'执行结果不确定，请先核实执行端'}]});await p.action('task',task.id);
 assert.match(p.overlay(),/重新执行/);assert.match(p.overlay(),/disabled aria-disabled="true"/);assert.match(p.overlay(),/执行结果不确定/);
});


test('retry confirmation cannot submit twice while candidate evaluation is pending and retains a recoverable error',async()=>{
 const p=page(),task={id:'legacy-task',project:'unassigned',title:'Legacy',status:'error',canRetry:true,actionVersion:'version',runId:'old-run',confirmationRevision:1};
 await p.answer({value:{...snapshot,tasks:[task]}});await p.action('task-retry',task.id);
 const pending=p.action('task-action-confirm');assert.equal(p.requests.length,1);assert.equal(p.requests[0].method,'actOnProjectTask');assert.match(p.overlay(),/正在检查执行条件/);
 await p.action('task-action-confirm');assert.equal(p.requests.length,1);
 await p.answer({error:'候选配置已变化',errorCode:'STALE_DECISION'});await pending;assert.match(p.overlay(),/>确认<\/button>/);assert.doesNotMatch(p.overlay(),/正在检查执行条件/);
});


test('project center provides task return and temporary area; project details return to project center',async()=>{
 const p=page(),project={id:'p',title:'Project',description:'Goal',goal:'Goal',stage:'Active',workspace:'/projects/p',session:1,canChat:true,messages:[]};
 await p.answer({value:{...snapshot,settings:{root:'/projects',revision:1},projects:[project]}});
 assert.doesNotMatch(p.content(),/data-action="temporary-tasks"|data-action="settings"/);
 await p.action('projects');assert.match(p.content(),/data-action="home"/);assert.match(p.content(),/data-action="temporary-tasks"/);assert.doesNotMatch(p.content(),/data-action="settings"/);
 await p.action('project','p');assert.match(p.content(),/data-action="nav-back" data-id="projects" aria-label="返回上一位置"/);
 await p.action('projects');await p.action('temporary-tasks');assert.match(p.content(),/data-action="nav-back" data-id="projects" aria-label="返回上一位置"/);assert.match(p.content(),/新建临时任务/);
 await p.action('home');assert.equal(vm.runInContext('state.view',p.context),'hub');
});

test('temporary creation form submits once and opens the created task; failure retains input and command ID',async()=>{
 const p=page(),task={id:'new-temp',project:'unassigned',title:'New task',description:'Full instruction',status:'queued',recommendation:[],candidateChecks:[]};
 await p.answer({value:{...snapshot,settings:{root:'/projects',revision:1}}});await p.action('projects');await p.action('temporary-tasks');await p.action('create-temporary');
 vm.runInContext("document.getElementById('temporary-title');document.getElementById('temporary-description');",p.context);p.elements.get('temporary-title').value=task.title;p.elements.get('temporary-description').value=task.description;
 let pending=p.action('create-temporary-confirm');const input={...p.requests[0].input};assert.equal(p.requests[0].method,'createTemporaryTask');assert.equal(input.description,task.description);assert.match(p.overlay(),/正在创建并规划/);
 await p.action('create-temporary-confirm');assert.equal(p.requests.length,1);
 await p.answer({error:'Connection failed'});await pending;assert.equal(p.elements.get('temporary-title').value,task.title);assert.equal(p.elements.get('temporary-description').value,task.description);
 pending=p.action('create-temporary-confirm');assert.equal(p.requests[0].input.commandId,input.commandId);await p.answer({value:{taskId:task.id,dispatchState:'queued'}});assert.equal(p.requests[0].method,'taskPage');await p.answer({value:{...snapshot,settings:{root:'/projects',revision:1},tasks:[task]}});await pending;
 assert.match(p.overlay(),/New task/);assert.equal(vm.runInContext('state.overlay.id',p.context),task.id);
});


test('project root settings are available to planners and hidden from executor settings',async()=>{
 assert.deepEqual(await service({config:{role:'executor'}}).projectSettings(),{enabled:false});
 assert.deepEqual(await service({config:{role:'planner'},projects:{settings:()=>({root:'/projects',revision:3})}}).projectSettings(),{enabled:true,root:'/projects',revision:3});
});


test('task panel shows multi-hour elapsed time and refreshes an explicitly requested progress response without redispatch',async()=>{
 const p=page(),task={id:'long-task',project:'unassigned',title:'Long task',status:'running',canRequestStatus:true,canCancel:true,actionVersion:'v1',runId:'run1',executionStartedAt:new Date(Date.now()-9000000).toISOString(),executionEndedAt:null};
 await p.answer({value:{...snapshot,tasks:[task]}});assert.match(p.content(),/已运行 0 d 02:30:/);
 await p.action('task',task.id);assert.match(p.overlay(),/刷新执行状态/);
 const pending=p.action('task-status',task.id);assert.equal(p.requests[0].method,'actOnProjectTask');assert.equal(p.requests[0].input.action,'status');
 await p.action('task-status',task.id);assert.equal(p.requests.length,1);
 await p.answer({value:{}});
 const requested={...task,progressRequest:{requestId:'req',requestedAt:new Date().toISOString()}};
 await p.answer({value:{...snapshot,tasks:[requested]}});await pending;assert.match(p.overlay(),/等待执行端回报/);
 const refresh=p.startPoll();await p.answer({value:{...snapshot,tasks:[{...requested,progressRequest:{...requested.progressRequest,summary:'正在整理结果，已完成 3 步',reportedAt:new Date().toISOString()}}]}});await refresh;
 assert.match(p.overlay(),/正在整理结果，已完成 3 步/);assert.match(p.overlay(),/回报时间/);assert.equal(p.requests.length,0);
 assert.equal(vm.runInContext("elapsedText('2026-10-01T00:00:00Z','2026-10-03T01:02:03Z')",p.context),'2 d 01:02:03');
});

test('conversation polling preserves the reading position and composer, follows the bottom only when already there, and dismisses compact retry reminders',async()=>{
 const p=page(),task={id:'mobile-task',project:'unassigned',title:'测试任务2',status:'error',canRetry:true,canReconcile:false,runId:'run-old',actionVersion:'v1'};
 await p.answer({value:{...snapshot,tasks:[task]}});
 const conversation={taskId:task.id,workspace:'/temporary',generation:1,messages:[{id:'m1',role:'assistant',text:'Existing response'}],turns:[],sessions:[]};
 const open=p.action('task-chat',task.id);await p.answer({value:conversation});await open;
 assert.match(p.content(),/recovery-card/);assert.match(p.content(),/btn recovery-action/);assert.match(p.content(),/关闭测试任务2提醒/);
 const messages={dataset:{conversation:'temporary:mobile-task:1'},scrollTop:200,scrollHeight:1200,clientHeight:400},reminder={innerHTML:''},composer={value:'unfinished draft',selectionStart:5};let html='',writes=0;
 Object.defineProperty(messages,'innerHTML',{get:()=>html,set:value=>{html=value;writes++;messages.scrollTop=0;}});
 p.context.nodes={'#messages':messages,'#conversation-recovery':reminder,'#message-input':composer};
 vm.runInContext('document.querySelector=selector=>nodes[selector]||null;updateConversation()',p.context);
 messages.scrollTop=300;const initialWrites=writes,app=p.content();
 let pending=p.startPoll();await p.answer({value:{...snapshot,tasks:[task],nodes:[{sampledAt:1}]}});await p.answer({value:conversation});await pending;
 assert.equal(messages.scrollTop,300);assert.equal(writes,initialWrites,'unchanged messages must not be replaced for heartbeat-only changes');assert.equal(p.content(),app);assert.equal(composer.value,'unfinished draft');assert.equal(composer.selectionStart,5);
 const next={...conversation,messages:[...conversation.messages,{id:'m2',role:'assistant',text:'New response'}]};
 pending=p.startPoll();await p.answer({value:{...snapshot,tasks:[task]}});await p.answer({value:next});await pending;
 assert.equal(messages.scrollTop,300,'new output does not take the user away from older messages');assert.equal(writes,initialWrites+1);
 messages.scrollTop=800;
 pending=p.startPoll();await p.answer({value:{...snapshot,tasks:[task]}});await p.answer({value:{...next,messages:[...next.messages,{id:'m3',role:'assistant',text:'Newest response'}]}});await pending;
 assert.equal(messages.scrollTop,messages.scrollHeight,'readers at the bottom follow new output');
 messages.scrollTop=250;await p.action('dismiss-recovery',task.id);assert.equal(reminder.innerHTML,'');assert.equal(messages.scrollTop,250);assert.equal(p.requests.length,0,'closing a reminder does not perform a task action');
 pending=p.startPoll();await p.answer({value:{...snapshot,tasks:[{...task,actionVersion:'new-heartbeat-version'}]}});await p.answer({value:next});await pending;
 assert.equal(reminder.innerHTML,'','routine refresh does not reopen a dismissed reminder');
 vm.runInContext("state.tasks[0].runId='new-run';updateConversation()",p.context);assert.match(reminder.innerHTML,/recovery-card/,'a new execution can present a new reminder');
});

test('conversation scroll restores the visible message anchor when preceding content changes height',()=>{
 const p=page();let top=300;
 const anchor={dataset:{messageId:'middle'},getBoundingClientRect:()=>({top:120,bottom:180})};
 const element={dataset:{conversation:'p:1'},scrollTop:top,scrollHeight:1400,clientHeight:500,getBoundingClientRect:()=>({top:100}),querySelectorAll:()=>[anchor]};
 p.context.scrollFixture=element;const saved=vm.runInContext('chatPosition(scrollFixture)',p.context);assert.equal(saved.anchor.id,'middle');assert.equal(saved.anchor.offset,20);
 anchor.getBoundingClientRect=()=>({top:170,bottom:230});p.context.savedPosition=saved;
 vm.runInContext('restoreChatPosition(scrollFixture,savedPosition)',p.context);assert.equal(element.scrollTop,350);
});


test('conversation recipient distinguishes executor messages with reply icons and keeps scheduler selection',async()=>{
 const p=page(),task={id:'direct-task',project:'unassigned',title:'Original task',status:'done'};
 await p.answer({value:{...snapshot,tasks:[task]}});
 const data={taskId:task.id,workspace:'/temporary',generation:1,messages:[{id:'direct1',role:'user',text:'只问现状',executor:'mbp-executor',sessionId:'session1',state:'completed'},{id:'direct2',role:'assistant',text:'已经完成',executor:'mbp-executor',sessionId:'session1'}],turns:[],sessions:[],executorTargets:[{taskId:task.id,nodeId:'mbp-executor',sessionId:'session1',title:task.title}]};
 const open=p.action('task-chat',task.id);await p.answer({value:data});await open;
 assert.match(p.content(),/发给执行端 · mbp-executor/);assert.match(p.content(),/回复来自执行端 · mbp-executor/);assert.match(p.content(),/message-destination/);
 await p.action('recipient');assert.match(p.overlay(),/调度者/);assert.match(p.overlay(),/session1/);
 await p.action('recipient-select','session1');assert.match(p.content(),/向执行端原会话发消息/);
 assert.equal(vm.runInContext('recipient().sessionId',p.context),'session1');
 p.elements.set('message-input',{value:'只给执行端的消息'});
 let send=p.documentEvents.submit({preventDefault(){},target:{id:'chat-form'}});
 assert.equal(p.requests[0].method,'sendExecutorMessage');assert.equal(p.requests[0].input.sessionId,'session1');assert.equal(p.requests[0].input.taskId,task.id);
 const messageId=p.requests[0].input.commandId;
 await p.answer({error:'连接超时'});await send;
 p.elements.get('message-input').value='另一条消息';await p.documentEvents.submit({preventDefault(){},target:{id:'chat-form'}});assert.equal(p.requests.length,0,'unknown prior delivery must not send different text under the old ID');
 p.elements.get('message-input').value='只给执行端的消息';send=p.documentEvents.submit({preventDefault(){},target:{id:'chat-form'}});
 assert.equal(p.requests[0].input.commandId,messageId);await p.answer({value:{}});await p.answer({value:data});await send;

 await p.action('recipient-select','');assert.equal(vm.runInContext('recipient()',p.context),undefined);
 assert.match(p.content(),/对话对象：调度者/);
});


test('task details retain scroll through changed data and offer fullscreen plus one manual decision entry',async()=>{
 const p=page(),task={id:'manual',project:'unassigned',title:'Manual',description:'Goal',status:'error',canConfirm:true,canComplete:true,canRequestMaterials:true,canCancel:true,canRetry:true,run:'old',runState:'failed',recommendation:[],candidateChecks:[]};
 await p.answer({value:{...snapshot,tasks:[task]}});await p.action('task',task.id);
 assert.match(p.overlay(),/data-action="detail-fullscreen"/);assert.match(p.overlay(),/人工确认/);
 assert.doesNotMatch(p.overlay(),/data-action="task-cancel"|标记已处理/);
 const body={scrollTop:385};p.context.document.querySelector=selector=>selector==='#overlays .modal-body'?body:null;
 const overlay=p.elements.get('overlays');let currentHtml=overlay.innerHTML;
 Object.defineProperty(overlay,'innerHTML',{get:()=>currentHtml,set:value=>{currentHtml=value;body.scrollTop=0;}});
 vm.runInContext("state.tasks[0].report='fresh report';renderOverlay()",p.context);assert.equal(body.scrollTop,385);
 await p.action('detail-fullscreen');assert.match(p.overlay(),/task-detail expanded/);assert.equal(body.scrollTop,385);
 await p.action('task-manual',task.id);assert.match(p.overlay(),/已完成，要求补齐材料/);assert.match(p.overlay(),/已完成，不要求补齐材料/);assert.match(p.overlay(),/取消任务/);
 p.documentEvents.change({target:{name:'manual-choice',value:'complete'}});
 const pending=p.action('manual-confirm-submit');assert.equal(p.requests[0].input.action,'complete');
 await p.action('manual-confirm-submit');assert.equal(p.requests.length,1);
 await p.answer({value:{}});await p.answer({value:{...snapshot,tasks:[{...task,status:'done'}]}});await pending;
 assert.match(p.overlay(),/Manual/);
});


test('automatic fullscreen stays stable when expanding the host changes iframe width across the breakpoint',async()=>{
 const p=page(),task={id:'small',project:'unassigned',title:'Small',status:'error',run:'r',recommendation:[],candidateChecks:[]};
 await p.answer({value:{...snapshot,tasks:[task]}});p.context.innerWidth=700;await p.action('task',task.id);
 assert.match(p.overlay(),/task-detail expanded/);
 p.context.innerWidth=850;vm.runInContext('renderOverlay()',p.context);assert.match(p.overlay(),/task-detail expanded/);
 await p.action('detail-fullscreen');assert.doesNotMatch(p.overlay(),/task-detail expanded/);
 await p.action('close');await p.action('task',task.id);assert.match(p.overlay(),/Small/);
});


test('closing task submenus returns to the same detail and reading position without submitting',async()=>{
 const p=page(),task={id:'nested',project:'unassigned',title:'Nested task',status:'error',canConfirm:true,canComplete:true,canRequestMaterials:true,canCancel:true,canRetry:true,run:'r',recommendation:[],candidateChecks:[]};
 await p.answer({value:{...snapshot,tasks:[task]}});await p.action('task',task.id);
 const body={scrollTop:250};p.context.document.querySelector=selector=>selector==='#overlays .modal-body'?body:null;
 const overlay=p.elements.get('overlays');let html=overlay.innerHTML;
 Object.defineProperty(overlay,'innerHTML',{get:()=>html,set:value=>{html=value;body.scrollTop=0;}});
 await p.action('task-manual',task.id);await p.action('close');assert.match(p.overlay(),/aria-label="Nested task"/);assert.equal(body.scrollTop,250);
 await p.action('task-retry',task.id);p.documentEvents.keydown({key:'Escape'});assert.match(p.overlay(),/aria-label="Nested task"/);assert.equal(body.scrollTop,250);
 await p.action('task-manual',task.id);const backdrop={dataset:{action:'backdrop'},closest(){return this}};p.documentEvents.click({target:backdrop});assert.match(p.overlay(),/aria-label="Nested task"/);assert.equal(body.scrollTop,250);
 assert.equal(p.requests.length,0);await p.action('close');assert.equal(p.overlay(),'');
});


test('execution report renders Markdown safely and updates in place when supplemental material arrives',async()=>{
 const p=page(),task={id:'report',project:'unassigned',title:'Report task',status:'done',run:'r',recommendation:[],candidateChecks:[],report:'尚未收到执行报告',materialsStatus:'requested',manualCompletion:{materials:'pending'}};
 await p.answer({value:{...snapshot,tasks:[task]}});await p.action('task',task.id);assert.match(p.overlay(),/等待执行端回复/);
 const markdown='# Result\n\n**完成** 与 `file.md`\n\n| 文件 | 状态 |\n| --- | --- |\n| test.md | ready |\n\n- item\n  - nested\n\n> quote\n\n```sh\nprintf "<hello>"\n```\n\n[docs](https://example.com)\n\n<script>alert(1)</script>\n[bad](javascript:alert(1))\n![external](https://example.com/pixel.png)';
 const next={...task,report:markdown,reportId:'supplement',reportSource:'supplement',materialsStatus:'received',reportHistory:[{reportId:'old',title:'Original',body:'Old **report**',recordedAt:'earlier'}]};
 const pending=p.startPoll();await p.answer({value:{...snapshot,tasks:[next]}});await pending;
 const html=p.overlay();assert.doesNotMatch(html,/<\/section>}<\/div>/,'no template delimiter leaks after the report');assert.equal((html.match(/<h3>执行报告<\/h3>/g)||[]).length,1);assert.doesNotMatch(html,/<h3>补交材料/);assert.doesNotMatch(html,/尚未收到执行报告/);
 for(const tag of ['<h1>Result</h1>','<strong>完成</strong>','<table>','<blockquote>','<ul>','<pre><code class="language-sh"'])assert.ok(html.includes(tag),tag);
 assert.match(html,/已收到执行端补交/);assert.match(html,/target="_blank" rel="noopener noreferrer"/);assert.match(html,/&lt;script&gt;/);assert.doesNotMatch(html,/<script>|<img|href="javascript:/);
});

test('snapshot refresh preserves main scroll through DOM replacement, read errors and recovery',async()=>{
 for(const view of ['hub','projects']){
  const p=page();await p.answer({value:snapshot});if(view==='projects')await p.action('projects');
  let scroll={scrollTop:420,scrollLeft:75},html=p.content();
  p.context.document.querySelector=selector=>selector==='#app .page, #app .hub-main'?scroll:null;
  Object.defineProperty(p.elements.get('app'),'innerHTML',{get:()=>html,set:value=>{html=value;scroll={scrollTop:0,scrollLeft:0};}});
  let pending=p.startPoll();await p.answer({value:{...snapshot,nodes:[{sampledAt:1}]}});await pending;
  assert.equal(scroll.scrollTop,420,view+' retains vertical position after polling');assert.equal(scroll.scrollLeft,75);
  pending=p.startPoll();await p.answer({error:'temporary read failure',errorCode:'gateway/disconnected'});await pending;
  assert.equal(scroll.scrollTop,420,view+' retains position while showing a read error');
  pending=p.startRetry();await p.answer({value:{...snapshot,nodes:[{sampledAt:2}]}});await pending;
  assert.equal(scroll.scrollTop,420,view+' retains position after recovery');
  await p.action(view==='hub'?'projects':'home');assert.equal(scroll.scrollTop,0,'navigation starts at the destination top');
 }
});

test('main scroll is not carried across filters or project identities',async()=>{
 const p=page();await p.answer({value:snapshot});let scroll={scrollTop:320,scrollLeft:30},html=p.content();
 p.context.document.querySelector=selector=>selector==='#app .page, #app .hub-main'?scroll:null;
 Object.defineProperty(p.elements.get('app'),'innerHTML',{get:()=>html,set:value=>{html=value;scroll={scrollTop:0,scrollLeft:0};}});
 await p.action('filter','review');assert.equal(scroll.scrollTop,0);assert.equal(scroll.scrollLeft,0);
 scroll.scrollTop=190;vm.runInContext('render()',p.context);assert.equal(scroll.scrollTop,190,'same-view redraw retains reading position');
 vm.runInContext("state.project='different-project';render()",p.context);assert.equal(scroll.scrollTop,0);
});

test('review, approval and running tasks expose cancellation without a misleading manual completion menu',async()=>{
 for(const props of [
  {status:'review',reviewStatus:'pending_user'},
  {status:'review',confirmationPending:true},
  {status:'running'},
 ]){
  const p=page(),task={id:'decision',project:'unassigned',title:'Decision',canConfirm:true,canComplete:false,canRequestMaterials:false,canCancel:true,...props};
  await p.answer({value:{...snapshot,tasks:[task]}});await p.action('task',task.id);
  assert.doesNotMatch(p.overlay(),/data-action="task-manual"/);
  assert.match(p.overlay(),/data-action="task-cancel"/);
  if(props.reviewStatus)assert.match(p.overlay(),/审核通过[\s\S]*审核不通过/);
  if(props.confirmationPending)assert.match(p.overlay(),/批准执行/);
  await p.action('task-cancel',task.id);
  assert.match(p.overlay(),/取消此任务并停止后续执行/);
  assert.doesNotMatch(p.overlay(),/已完成，/);
  await p.action('close');assert.match(p.overlay(),/aria-label="Decision"/);
  assert.equal(p.requests.length,0,'opening and closing confirmation must not submit a decision');
 }
});

test('review decisions preserve their distinct accept and reject commands',async()=>{
 for(const action of ['accept','reject']){
  const p=page(),task={id:'review',project:'unassigned',title:'Review',status:'review',reviewStatus:'pending_user',canCancel:true,actionVersion:'v1',runId:'r1',confirmationRevision:1};
  await p.answer({value:{...snapshot,tasks:[task]}});await p.action('task',task.id);await p.action('task-'+action,task.id);
  const pending=p.action('task-action-confirm');assert.equal(p.requests[0].input.action,action);assert.equal(p.requests[0].input.runId,'r1');
  await p.answer({value:{}});await p.answer({value:{...snapshot,tasks:[{...task,status:action==='accept'?'done':'error'}]}});await pending;
 }
});

test('cancelled task explains why redispatch is disabled and executor cannot cancel',async()=>{
 const p=page(),task={id:'cancelled',project:'unassigned',title:'Cancelled',status:'cancelled',nativeState:'cancelled',canRetry:false};
 await p.answer({value:{...snapshot,tasks:[task]}});await p.action('task',task.id);
 assert.match(p.overlay(),/已取消的任务不支持直接重新执行/);
 assert.match(p.overlay(),/data-action="task-retry"[^>]*disabled/);
 const readonly=page();await readonly.answer({value:{...snapshot,tasks:[{...task,status:'review',canCancel:true}],viewContext:{role:'executor',scope:'node',nodeId:'mbp'}}});
 await readonly.action('task',task.id);assert.doesNotMatch(readonly.overlay(),/data-action="task-cancel"/);
 await readonly.action('task-cancel',task.id);assert.equal(readonly.requests.length,0);assert.equal(readonly.elements.get('toast').dataset.status,'error');
});

test('retry feedback survives polling and failed submission, then reaches the action RPC',async()=>{
 const p=page(),task={id:'feedback',project:'unassigned',title:'Feedback',status:'error',reviewStatus:'rejected',canRetry:true,actionVersion:'v',runId:'r',confirmationRevision:1};
 const data={...snapshot,tasks:[task]};await p.answer({value:data});await p.action('task',task.id);await p.action('task-retry',task.id);
 assert.match(p.overlay(),/补充提示词（可选）/);
 const field={id:'retry-prompt',dataset:{},value:'补上边界测试 <example>'};p.elements.set('retry-prompt',field);p.documentEvents.input({target:field});
 const poll=p.startPoll();await p.answer({value:{...data,tasks:[{...task,report:'Updated while typing'}]}});await poll;assert.equal(vm.runInContext('state.overlay.retryPrompt',p.context),field.value);assert.equal(p.elements.get('retry-prompt').value,field.value);
 let submit=p.action('task-action-confirm');const command=p.requests[0].input.commandId;
 assert.equal(p.requests[0].input.retryPrompt,field.value);await p.answer({error:'暂时离线'});await submit;
 assert.match(p.overlay(),/补上边界测试 &lt;example&gt;/);
 submit=p.action('task-action-confirm');assert.equal(p.requests[0].input.commandId,command);await p.answer({value:{}});await p.answer({value:data});await submit;
});

test('schedule entry is separate from temporary tasks; history opens the selected Run result',async()=>{
 const p=page(),s={scheduleId:'s',taskId:'scheduled',title:'Recurring',project:'unassigned',enabled:true,revision:2,intervalMs:60000,nextDueAt:'2026-10-01T13:00:00Z',overlap:'skip',node:'mbp',model:'small',occurrences:[{runId:'one',scheduledFor:'2026-10-01T12:00:00Z',status:'admitted'},{runId:'two',scheduledFor:'2026-10-01T12:01:00Z',status:'admitted'}]};
 await p.answer({value:{...snapshot,scheduleRuntime:{enabled:true,ticking:true},tasks:[{id:'scheduled',kind:'scheduled',title:'Recurring',project:'unassigned',status:'pending_user'},{id:'temp',kind:'adhoc',title:'One off',project:'unassigned',status:'queued'}],schedules:[s],runs:[{id:'one',taskId:'scheduled',state:'succeeded',model:'small',node:'mbp'},{id:'two',taskId:'scheduled',state:'succeeded',model:'small',node:'mbp'}],reports:[{id:'r1',taskId:'scheduled',runId:'one',kind:'result',body:'First result'},{id:'r2',taskId:'scheduled',runId:'two',kind:'result',body:'Second result'}]}});
 await p.action('projects');assert.match(p.content(),/定时计划/);await p.action('temporary-tasks');assert.match(p.content(),/One off/);assert.doesNotMatch(p.content(),/Recurring/);await p.action('schedules');assert.match(p.content(),/Recurring/);await p.action('schedule-detail','s');assert.match(p.content(),/触发历史/);await p.action('schedule-run','one');assert.match(p.overlay(),/First result/);assert.doesNotMatch(p.overlay(),/Second result/);
});
test('schedule create preserves draft and command on failure; pause submits expected revision',async()=>{
 const p=page();await p.answer({value:snapshot});let pending=p.action('create-schedule');assert.equal(p.requests[0].method,'scheduleOptions');await p.answer({value:{projects:[{id:'p',title:'Project'}],routes:[{id:'route',label:'MBP Luna',workspaceLabel:'Work',route:{nodeId:'MBP',provider:'codex',model:'luna',reasoningEffort:'high',workspaceId:'ws'}}]}});await pending;
 vm.runInContext("Object.assign(state.overlay.draft,{title:'Check',description:'Report',projectId:'p',routeId:'route',minutes:'1'})",p.context);
 pending=p.action('create-schedule-confirm');const request=p.requests[0].input;assert.equal(p.requests[0].method,'createScheduledPlan');assert.equal(request.cadence.minutes,1);await p.answer({error:'Connection failed'});await pending;assert.match(p.overlay(),/Check/);assert.equal(vm.runInContext('state.overlay.commandId',p.context),request.commandId);
 vm.runInContext("state.records.schedules=[{scheduleId:'s',enabled:true,revision:7,title:'Check'}]",p.context);await p.action('schedule-control','s');pending=p.action('schedule-control-confirm');assert.equal(p.requests[0].input.expectedRevision,7);assert.equal(p.requests[0].input.enabled,false);await p.answer({error:'Changed'});await pending;
});
test('executor cannot create or control scheduled plans through project RPC',async()=>{
 const executor=service({config:{role:'executor'}}),denied=e=>e.details?.reason==='PLANNER_REQUIRED';await assert.rejects(executor.scheduleOptions(),denied);await assert.rejects(executor.createScheduledPlan({}),denied);await assert.rejects(executor.controlScheduledPlan({}),denied);
});

function expandedContentOnly(html){let depth=0;return html.split(/(<\/?details\b[^>]*>)/).filter(part=>{if(/^<details\b/.test(part)){depth++;return false}if(/^<\/details/.test(part)){depth--;return false}return depth===0}).join('');}
test('plain task details separate requirements, saved context and history; machine IDs stay collapsed and linked executions use arrow cards',async()=>{
 const p=page(),uuid='e4408886-5cf1-4b57-a5b5-7cfb15184507',t={id:'scheduled-task-long-id',title:'Check',project:'p',description:'Current task requirements',status:'review',nativeState:'ready',runId:uuid,run:uuid,runState:'succeeded',executionStartedAt:'2026-10-11T13:00:00Z',executionEndedAt:'2026-10-11T13:01:00Z',report:'Finished\n'+uuid,reportId:'report-secret-long-id',canRequestStatus:false};
 const r={id:uuid,taskId:t.id,state:'succeeded',createdAt:t.executionStartedAt,inputSnapshot:{description:'Saved execution requirements',project:{title:'Project',goal:'Deliver a useful result'},notes:[{id:'note-id',title:'User reference',body:'Useful supplied context'}]}};
 await p.answer({value:{...snapshot,projects:[{id:'p',title:'Project',goal:'Deliver',messages:[]}],tasks:[t],runs:[r],reports:[{id:t.reportId,runId:uuid,taskId:t.id,kind:'result',body:t.report}]}});await p.action('task',t.id);const html=p.overlay(),visible=expandedContentOnly(html);
 for(const title of ['执行进度','执行报告','执行历史','关联'])assert.ok(visible.includes(title),title);
 for(const title of ['任务要求'])assert.ok(html.includes(title),title);
 assert.doesNotMatch(visible,/Current task requirements|Saved execution requirements|Useful supplied context/);assert.match(html,/Current task requirements/);assert.doesNotMatch(html,/Saved execution requirements|Useful supplied context/);assert.doesNotMatch(visible,/子任务协作|点击“请求运行状态”|data-action="task-status"/);
 // Check rendered text, excluding identifier-bearing navigation attributes.
 const text=visible.replace(/<[^>]+>/g,'');assert.doesNotMatch(text,/e4408886|scheduled-task-long-id|report-secret-long-id/);assert.match(html,/e4408886/);assert.match(visible,/class="link-card activity-card" data-action="schedule-run"/);assert.match(visible,/class="link-arrow" aria-hidden="true"/);
 await p.action('schedule-run',uuid);assert.match(p.overlay(),/本次执行结果/);assert.match(p.overlay(),/Saved execution requirements/);assert.doesNotMatch(expandedContentOnly(p.overlay()).replace(/<[^>]+>/g,''),/e4408886/);
});
test('progress query is adjacent to current progress and disappears after completion',async()=>{
 const p=page(),t={id:'running',title:'Working',project:'unassigned',status:'running',runState:'running',canRequestStatus:true,executionStartedAt:'2026-10-11T13:00:00Z'};await p.answer({value:{...snapshot,tasks:[t]}});await p.action('task',t.id);assert.match(p.overlay(),/<h3>执行进度<\/h3>[\s\S]*?data-action="task-status"[\s\S]*?<\/section>/);assert.equal((p.overlay().match(/data-action="task-status"/g)||[]).length,1);
 const poll=p.startPoll();await p.answer({value:{...snapshot,tasks:[{...t,runState:'succeeded',status:'review',canRequestStatus:false,executionEndedAt:'2026-10-11T13:01:00Z'}]}});await poll;assert.doesNotMatch(p.overlay(),/data-action="task-status"|尚无步骤回报|点击“请求运行状态”/);
});


test('cross-page return restores task detail, filter and scroll without rolling back fresh records',async()=>{
 const p=page(),t={id:'t',project:'p',title:'Task',description:'Goal',status:'review',runId:'r',runState:'succeeded',recommendation:[],candidateChecks:[]};
 const pr={id:'p',title:'Project',goal:'Goal',workspace:'/p',session:0,messages:[]};
 await p.answer({value:{...snapshot,projects:[pr],tasks:[t],runs:[{id:'r',taskId:'t',state:'succeeded'}],schedules:[{scheduleId:'s',taskId:'t',title:'Plan',project:'p',intervalMs:60000,occurrences:[]}]}});
 let main={scrollTop:240,scrollLeft:12},body={scrollTop:0,scrollLeft:0},html=p.content(),overlay=p.overlay();
 p.context.document.querySelector=selector=>selector==='#app .page, #app .hub-main'?main:selector==='#overlays .modal-body'?body:null;
 Object.defineProperty(p.elements.get('app'),'innerHTML',{get:()=>html,set:value=>{html=value;main={scrollTop:0,scrollLeft:0};}});
 Object.defineProperty(p.elements.get('overlays'),'innerHTML',{get:()=>overlay,set:value=>{overlay=value;body={scrollTop:0,scrollLeft:0};}});
 await p.action('filter','review');main.scrollTop=240;await p.action('task','t');body.scrollTop=320;
 await p.action('schedule-detail','s');assert.equal(vm.runInContext('state.view',p.context),'schedule-detail');
 main.scrollTop=125;await p.action('schedule-run','r');assert.match(p.overlay(),/本次执行结果/);
 await p.action('nav-back');assert.equal(vm.runInContext('state.view',p.context),'schedule-detail');assert.equal(vm.runInContext('state.overlay',p.context),null);assert.equal(main.scrollTop,125);
 vm.runInContext("state.tasks[0].description='Fresh requirement'",p.context);
 await p.action('nav-back');assert.equal(vm.runInContext('state.view',p.context),'hub');assert.equal(vm.runInContext('state.filter',p.context),'review');assert.match(p.overlay(),/Fresh requirement/);assert.equal(body.scrollTop,320);assert.equal(main.scrollTop,240);
 await p.action('close');assert.equal(p.overlay(),'');assert.equal(main.scrollTop,240);assert.equal(vm.runInContext('navigationHistory.length',p.context),0);
});

test('project navigation returns to full panel with its exact tab, scope and search',async()=>{
 const p=page();await p.answer({value:{...snapshot,projects:[{id:'p',title:'Project',goal:'Goal',session:0,messages:[]}]}});
 await p.action('fullpanel');await p.action('panel-tab','tasks');vm.runInContext("state.scope='p';state.search='needle'",p.context);
 await p.action('project','p');await p.action('nav-back');
 assert.equal(vm.runInContext('state.view',p.context),'fullpanel');assert.equal(vm.runInContext('state.panelTab',p.context),'tasks');assert.equal(vm.runInContext('state.scope',p.context),'p');assert.equal(vm.runInContext('state.search',p.context),'needle');
 await p.action('nav-back');assert.equal(vm.runInContext('state.view',p.context),'hub');
});

test('back without an origin uses its declared fallback and does not replay commands',async()=>{
 const p=page();await p.answer({value:snapshot});vm.runInContext("state.view='schedules'",p.context);
 await p.action('nav-back','projects');assert.equal(vm.runInContext('state.view',p.context),'projects');assert.equal(p.requests.length,0);
});


test('project picker cancellation returns to its source without leaving a stale navigation entry',async()=>{
 const p=page();await p.answer({value:snapshot});await p.action('fullpanel');await p.action('panel-tab','reports');
 await p.action('pick-project');await p.action('scope-cancel');assert.equal(vm.runInContext('state.view',p.context),'fullpanel');assert.equal(vm.runInContext('state.panelTab',p.context),'reports');
 await p.action('pick-project');await p.action('scope-select','all');assert.equal(vm.runInContext('state.view',p.context),'fullpanel');
 await p.action('nav-back');assert.equal(vm.runInContext('state.view',p.context),'hub');
});


test('a completed review action keeps the task return route without replaying the mutation',async()=>{
 const p=page(),t={id:'t',project:'unassigned',title:'Task',status:'review',canAccept:true,runId:'r',actionVersion:'v',confirmationRevision:0};
 const data={...snapshot,tasks:[t]};await p.answer({value:data});await p.action('task','t');await p.action('task-accept','t');
 const pending=p.action('task-action-confirm');await p.answer({value:{}});await p.answer({value:data});await pending;
 assert.match(p.overlay(),/返回上一位置/);await p.action('close');assert.equal(p.overlay(),'');assert.equal(p.requests.length,0);assert.equal(vm.runInContext('navigationHistory.length',p.context),0);
});


test('requirements are collapsed and identical execution snapshots are not duplicated; results come first',async()=>{
 const p=page(),t={id:'same',project:'unassigned',title:'Daily',description:'A very long instruction',status:'error',runId:'r',runState:'uncertain',report:'执行回执：Native result rejected: SCHEMA_VALIDATION'};
 await p.answer({value:{...snapshot,tasks:[t],runs:[{id:'r',taskId:'same',state:'uncertain',settlementSummary:'Native result rejected: SCHEMA_VALIDATION',inputSnapshot:{description:t.description}}]}});await p.action('task','same');const html=p.overlay();
 assert.equal((html.match(/A very long instruction/g)||[]).length,1);assert.doesNotMatch(html,/本次执行输入/);assert.ok(html.indexOf('执行报告')<html.indexOf('任务要求'));assert.doesNotMatch(expandedContentOnly(html),/A very long instruction|SCHEMA_VALIDATION/);assert.match(expandedContentOnly(html),/结果提交未通过校验/);await p.action('schedule-run','r');assert.match(p.overlay(),/与当前任务要求一致，不重复展示/);
});
test('related execution cards combine task and run with consistent project, status, node and parent linkage',async()=>{
 const p=page(),root={id:'root',title:'Daily',project:'p',status:'error',runId:'r',runState:'uncertain'},child={id:'child',title:'PC collector',description:'Long child instructions',project:'unassigned',parentTaskId:'root',parentRunId:'r',status:'error',runId:'cr',node:'PC_AU'};
 await p.answer({value:{...snapshot,projects:[{id:'p',title:'Reports',goal:'Daily'}],tasks:[root,child],runs:[{id:'r',taskId:'root',state:'uncertain',node:'MBP'},{id:'cr',taskId:'child',parentRunId:'r',state:'uncertain',node:'PC_AU'}]}});await p.action('task','root');assert.doesNotMatch(p.overlay(),/data-recursive-task=/);await p.action('schedule-run','r');const html=p.overlay(),tree=html.slice(html.indexOf('<section class="panel recursive-tree">'));
 assert.equal((tree.match(/<strong>PC collector<\/strong>/g)||[]).length,1);assert.match(tree,/本次执行的子任务/);assert.match(tree,/Reports/);assert.match(tree,/独立任务/);assert.match(tree,/结果待核实/);assert.match(tree,/执行端：PC_AU/);assert.doesNotMatch(tree,/Long child instructions/);
});
test('diagnostic materials remain visibly unaccepted and never replace a validated run report',async()=>{
 const p=page(),t={id:'d',title:'Daily',project:'unassigned',status:'error',runId:'r',runState:'uncertain'};
 await p.answer({value:{...snapshot,tasks:[t],runs:[{id:'r',taskId:'d',state:'uncertain',diagnosticReport:{id:'diag',body:'Saved 24 summaries; child rejected'},settlementSummary:'Native result rejected: SCHEMA_VALIDATION'}]}});await p.action('task','d');assert.match(p.overlay(),/结果提交未通过校验/);assert.doesNotMatch(p.overlay(),/Saved 24 summaries/);await p.action('schedule-run','r');assert.match(p.overlay(),/Saved 24 summaries/);
 p.seed({...snapshot,tasks:[t],runs:[{id:'r',taskId:'d',state:'uncertain'}],reports:[{id:'good',taskId:'d',kind:'result',runId:'r',body:'Accepted report'}]});await p.action('schedule-run','r');assert.match(p.overlay(),/Accepted report/);assert.doesNotMatch(p.overlay().split('data-detail-group="process"')[0],/Saved 24 summaries/);
});

test('report retry settings save once with task revision and remain read-only on executors',async()=>{
 const p=page(),t={id:'retry-task',title:'Daily',project:'unassigned',description:'Instructions',status:'error',revision:7,maxResultRetries:2};
 await p.answer({value:{...snapshot,tasks:[t]}});await p.action('task',t.id);await p.action('report-retry-settings',t.id);
 assert.match(p.overlay(),/报告校验重试/);
 const get=p.context.document.querySelector;p.context.document.querySelector=s=>s==='#report-retry-count'?{value:'0'}:get(s);
 const pending=p.action('report-retry-save');assert.equal(p.requests[0].method,'setReportRetryLimit');assert.equal(p.requests[0].input.expectedRevision,7);assert.equal(p.requests[0].input.maxRetries,0);
 await p.action('report-retry-save');assert.equal(p.requests.length,1);
 await p.answer({value:{}});await p.answer({value:{...snapshot,tasks:[{...t,maxResultRetries:0,revision:8}]}});await pending;
 assert.match(p.overlay(),/自动重新执行最多 0 次/);
 const executor=service({config:{role:'executor'}});await assert.rejects(executor.setReportRetryLimit({commandId:'x',taskId:t.id,expectedRevision:7,maxRetries:2}),error=>error.details.reason==='PLANNER_REQUIRED');
});

test('needs-attention filter is visible and distinct from review',async()=>{
 const p=page();await p.answer({value:{...snapshot,tasks:[{id:'error',title:'Broken daily',project:'unassigned',status:'error'},{id:'review',title:'Review daily',project:'unassigned',status:'review'}]}});
 assert.match(p.content(),/data-id="error" data-status="error"[^>]*><span>需处理<\/span><b>1<\/b>/);
 await p.action('filter','error');assert.match(p.content(),/Broken daily/);assert.doesNotMatch(p.content(),/Review daily/);
});
test('mobile hub retains the actual outer scroll container across heartbeat, errors and back navigation',async()=>{
 const p=page();p.context.innerWidth=393;await p.answer({value:snapshot});let hub={scrollTop:430,scrollLeft:0},inner={scrollTop:0,scrollLeft:0},html=p.content();
 p.context.document.querySelector=selector=>selector==='#app .hub-layout'?hub:selector==='#app .page, #app .hub-main'?inner:null;
 Object.defineProperty(p.elements.get('app'),'innerHTML',{get:()=>html,set:value=>{html=value;hub={scrollTop:0,scrollLeft:0};inner={scrollTop:0,scrollLeft:0};}});
 let pending=p.startPoll();await p.answer({value:{...snapshot,nodes:[{observedAt:1}]}});await pending;assert.equal(hub.scrollTop,430);assert.equal(inner.scrollTop,0);
 pending=p.startPoll();await p.answer({error:'temporary failure'});await pending;assert.equal(hub.scrollTop,430);
 pending=p.startRetry();await p.answer({value:{...snapshot,nodes:[{observedAt:2}]}});await pending;assert.equal(hub.scrollTop,430);
 await p.action('projects');assert.equal(hub.scrollTop,0);await p.action('nav-back');assert.equal(hub.scrollTop,430);
});
test('history is bounded, keeps selected page through polling, and never renders array indexes as relations',async()=>{
 const p=page(),t={id:'daily',title:'Daily',project:'unassigned',status:'review',runId:'r12'},runs=Array.from({length:12},(_,i)=>({id:'r'+(i+1),taskId:t.id,state:'succeeded',node:'PC_AU',createdAt:new Date(2026,9,i+1).toISOString()}));
 const data={...snapshot,tasks:[t],runs};await p.answer({value:data});await p.action('task',t.id);
 const history=()=>p.overlay().split('<h3>执行历史</h3>')[1].split('<h3>关联内容</h3>')[0];
 assert.equal((history().match(/data-action="schedule-run"/g)||[]).length,5);assert.match(history(),/第 12 次执行/);assert.doesNotMatch(history(),/第 7 次执行|activity-relation/);
 await p.action('history-older',t.id);assert.match(history(),/第 7 次执行/);assert.doesNotMatch(history(),/第 12 次执行/);
 const pending=p.startPoll();await p.answer({value:{...data,nodes:[{observedAt:2}]}});await pending;assert.match(history(),/第 7 次执行/);
 await p.action('history-older',t.id);assert.equal((history().match(/data-action="schedule-run"/g)||[]).length,2);assert.match(history(),/data-action="history-older"[^>]*disabled/);
 await p.action('history-newer',t.id);assert.match(history(),/第 7 次执行/);
});

test('accepted partial results have their own section and filter while retaining delivery gaps',async()=>{
 const p=page(),task={id:'accepted-daily',project:'unassigned',title:'Accepted daily',status:'accepted',stateLabel:'已验收',reviewStatus:'accepted',runState:'partial',runId:'accepted-run',reportId:'accepted-report',report:'Partial delivery; PC_AU source unavailable'};
 await p.answer({value:{...snapshot,tasks:[task],runs:[{id:'accepted-run',taskId:task.id,state:'partial',reviewStatus:'accepted'}],reports:[{id:'accepted-report',taskId:task.id,runId:'accepted-run',kind:'result',body:task.report}]}});
 assert.match(p.content(),/data-status="accepted"><span>已验收<\/span><span>1<\/span>/);
 assert.match(p.content(),/data-id="error" data-status="error"[^>]*><span>需处理<\/span><b>0<\/b>/);
 await p.action('filter','accepted');assert.match(p.content(),/Accepted daily/);assert.doesNotMatch(p.content(),/data-status="error"><span>需处理/);
 await p.action('task',task.id);assert.match(p.overlay(),/部分交付 · 已验收/);assert.match(p.overlay(),/PC_AU source unavailable/);
 assert.doesNotMatch(p.overlay(),/>审核通过<|>审核不通过<|>标记已处理</);
 assert.equal(vm.runInContext("runResultLabel({state:'partial',reviewStatus:'rejected'})",p.context),'部分交付 · 审核未通过');
});

test('schedule choices cascade by executor, model and effort; refresh keeps draft and requires a project',async()=>{
 const p=page();await p.answer({value:snapshot});
 const route=(id,nodeId,model,reasoningEffort)=>({id,workspaceLabel:nodeId+' workspace',route:{nodeId,provider:'live-provider',model,reasoningEffort,workspaceId:nodeId+'-ws'}});
 const options={projects:[{id:'p',title:'Daily project'}],routes:[route('a','MBP','live-a','low'),route('b','MBP','live-a','high'),route('c','PC_AU','live-b','high')]};
 let pending=p.action('create-schedule');await p.answer({value:options});await pending;
 assert.match(p.overlay(),/data-plan="nodeId"/);assert.match(p.overlay(),/data-plan="modelKey"/);assert.doesNotMatch(p.overlay(),/form-field">执行端与模型|独立计划（不关联项目）/);
 const change=(key,value)=>vm.runInContext(`updatePlanDraft({target:{dataset:{plan:${JSON.stringify(key)}},value:${JSON.stringify(value)}}})`,p.context);
 change('title','Keep me');change('description','Evidence');
 await p.action('create-schedule-confirm');assert.equal(p.requests.length,0);
 change('projectId','p');change('reasoningEffort','high');assert.equal(vm.runInContext('state.overlay.draft.routeId',p.context),'b');
 change('nodeId','PC_AU');assert.equal(vm.runInContext('state.overlay.draft.routeId',p.context),'c');
 assert.doesNotMatch(p.overlay().match(/data-plan="modelKey"[\s\S]*?<\/select>/)[0],/live-a/);
 pending=p.action('schedule-options-refresh');await p.answer({value:{...options,routes:[route('d','PC_AU','new-model','low')]}});await pending;
 assert.equal(vm.runInContext('state.overlay.draft.routeId',p.context),'d');assert.equal(vm.runInContext('state.overlay.draft.title',p.context),'Keep me');
});

test('new project exposes real model choices without a default, preserves draft through directory browsing and failure, and submits selection once',async()=>{
 const p=page();await p.answer({value:{...snapshot,settings:{root:'/projects',revision:1}}});
 const catalog={defaultSelection:null,providers:[{id:'live',name:'Live',models:[{id:'real',name:'Real model',reasoningEfforts:['low','high']}]}]};
 let pending=p.action('create');await new Promise(resolve=>setImmediate(resolve));assert.equal(p.requests[0].method,'conversationModels');await p.answer({value:catalog});await pending;
 assert.match(p.overlay(),/尚未配置默认统筹模型/);assert.match(p.overlay(),/项目工作区/);assert.match(p.overlay(),/创建项目<\/button>/);
 const form=p.overlay().match(/<form id="create-form">([\s\S]*?)<\/form>/)[1];for(const button of form.matchAll(/<button\b[^>]*>/g))assert.match(button[0],/type="button"/,'setup buttons must not implicitly submit project creation');
 vm.runInContext("document.getElementById('new-title');document.getElementById('new-goal');",p.context);p.elements.get('new-title').value='Saved name';p.elements.get('new-goal').value='Saved goal';
 p.documentEvents.change({target:{id:'project-provider',value:'live'}});p.documentEvents.change({target:{id:'project-model',value:'real'}});p.documentEvents.change({target:{id:'project-effort',value:'high'}});
 assert.match(p.overlay(),/value="Saved name"/);assert.match(p.overlay(),/>Saved goal<\/textarea>/);
 p.documentEvents.change({target:{id:'project-workspace-mode',value:'directory'}});
 pending=p.action('project-directory-open');assert.equal(p.requests[0].method,'projectDirectoryList');assert.equal(p.requests[0].input.path,'/projects');
 await p.answer({value:{path:'/projects',crumbs:[{path:'/',name:'/'}],entries:[{path:'/projects/sub',name:'sub',hidden:false}]}});await pending;
 assert.match(p.overlay(),/选择此目录/);assert.match(p.overlay(),/data-id="\/projects\/sub"/);
 await p.action('project-directory-cancel');p.documentEvents.change({target:{id:'project-workspace-mode',value:'new'}});assert.match(p.overlay(),/value="Saved name"/);
 pending=p.action('create-confirm');assert.equal(p.requests[0].method,'createProject');assert.deepEqual(JSON.parse(JSON.stringify(p.requests[0].input.selection)),{provider:'live',model:'real',reasoningEffort:'high'});assert.equal(p.requests.length,1);
 const command=p.requests[0].input.commandId;await p.action('create-confirm');assert.equal(p.requests.length,1);
 await p.answer({error:'模型授权已失效',errorCode:'PROJECT_MODEL_UNAVAILABLE'});await pending;
 assert.match(p.overlay(),/value="Saved name"/);assert.match(p.overlay(),/high/);
 pending=p.action('create-confirm');assert.equal(p.requests[0].input.commandId,command);await p.answer({error:'test stopped'});await pending;
});

test('new project opens with no directory and remains actionable after a model catalog read error',async()=>{
 const p=page();await p.answer({value:snapshot});const pending=p.action('create');await new Promise(resolve=>setImmediate(resolve));await p.answer({error:'目录暂不可用'});await pending;
 assert.match(p.overlay(),/项目工作区/);assert.match(p.overlay(),/刷新模型目录/);assert.match(p.overlay(),/目录暂不可用/);assert.match(p.overlay(),/模型设置/);
});


test('board columns page five tasks independently and clamp after refreshed counts shrink',async()=>{
 const p=page(),rows=['done','review'].flatMap(status=>Array.from({length:12},(_,i)=>({id:status+'-'+i,project:'unassigned',title:status+' task '+i,status,node:'VPS'})));
 await p.answer({value:{...snapshot,tasks:rows}});
 const column=status=>p.content().split('<section class="kanban-col" aria-label="'+({done:'已完成',review:'待确认'}[status])+'" data-dom-key="status:'+status+'">')[1].split('</section>')[0];
 assert.equal((column('done').match(/class="task-inline board-card"/g)||[]).length,5);
 assert.match(column('done'),/done task 0/);assert.doesNotMatch(column('done'),/done task 5/);assert.match(column('done'),/<span>12<\/span>/);
 await p.action('board-page',JSON.stringify({status:'done',delta:1}));assert.match(column('done'),/done task 5/);assert.match(column('review'),/review task 0/);
 await p.action('board-page',JSON.stringify({status:'review',delta:1}));await p.action('board-page',JSON.stringify({status:'done',delta:1}));
 assert.match(column('done'),/3 \/ 3/);assert.match(column('review'),/2 \/ 3/);
 let pending=p.startPoll();await p.answer({value:{...snapshot,tasks:rows.filter(t=>t.status==='review'||t.id==='done-0')}});await pending;
 assert.match(column('done'),/done task 0/);assert.doesNotMatch(column('done'),/board-pagination/);assert.match(column('review'),/2 \/ 3/);
 await p.action('filter','review');assert.doesNotMatch(p.content(),/aria-label="已完成"/);assert.match(column('review'),/2 \/ 3/);
});

test('project relationship graph stays expanded through updates and is independent of task detail disclosures',async()=>{
 const p=page(),project={id:'p',title:'Project',goal:'Goal',workspace:'/projects/p',session:1,canChat:true,messages:[]},data={...snapshot,projects:[project],tasks:[{id:'t',project:'p',title:'Task',status:'done',node:'VPS'}]};
 await p.answer({value:data});await p.action('project','p');
 const key=vm.runInContext("disclosureKey('project-graph','p')",p.context);
 p.documentEvents.toggle({target:{matches:()=>true,dataset:{detailState:key},open:true}});
 let pending=p.startPoll();await p.answer({value:{...data,tasks:[{...data.tasks[0],title:'Task updated'}]}});await pending;
 assert.match(p.content(),/<details class="panel" data-detail-state="[^"]+" open><summary>任务与产物关系/);
 await p.action('task','t');pending=p.startPoll();await p.answer({value:data});await pending;assert.match(p.content(),/<details class="panel"[^>]*open><summary>任务与产物关系/);await p.action('close');assert.match(p.content(),/<details class="panel" data-detail-state="[^"]+" open><summary>任务与产物关系/);
 p.documentEvents.toggle({target:{matches:()=>true,dataset:{detailState:key},open:false}});await p.action('project','p');assert.doesNotMatch(p.content(),/<details class="panel"[^>]*open><summary>任务与产物关系/);
});

test('relationship graph offers reachable first and last nodes for a large task history',async()=>{
 const p=page(),project={id:'p',title:'Large project',goal:'Goal',session:1,messages:[]};
 await p.answer({value:{...snapshot,projects:[project],tasks:Array.from({length:150},(_,i)=>({id:'t'+i,project:'p',title:'Task '+i,status:'done',node:'VPS',artifact:'Result '+i}))}});
 await p.action('project','p');assert.doesNotMatch(p.content(),/aria-label="产物：Result 149"/);await p.action('graph-more','p');assert.match(p.content(),/剩余 100/);await p.action('graph-more','p');await p.action('graph-more','p');assert.match(p.content(),/data-action="graph-scroll" data-id="end"/);assert.match(p.content(),/aria-label="产物：Result 149"/);
 const stage={scrollWidth:1180,scrollHeight:23800,scrollLeft:0,scrollTop:0,focus(){this.focused=true;}};
 vm.runInContext('document.querySelector',p.context);p.context.graphTestStage=stage;vm.runInContext("document.querySelector=selector=>selector==='.graph-stage'?graphTestStage:null",p.context);
 await p.action('graph-scroll','end');assert.equal(stage.scrollTop,23800);assert.equal(stage.scrollLeft,1180);assert.equal(stage.focused,true);
 await p.action('graph-scroll','start');assert.equal(stage.scrollTop,0);assert.equal(stage.scrollLeft,0);
});


test('only a visible rendered report records its exact version; hidden history and later runs stay unread',async()=>{
 const p=page(),t={id:'reading-task',project:'unassigned',title:'Report',status:'done',runId:'latest',reportId:'new',report:'Current body',unreadResultCount:2},reports=[{id:'old',taskId:t.id,runId:'earlier',kind:'result',body:'Old body',contentVersion:'a'.repeat(64),unread:true},{id:'new',taskId:t.id,runId:'latest',kind:'result',body:'Current body',contentVersion:'b'.repeat(64),unread:true}];
 await p.answer({value:{...snapshot,tasks:[t],reports,runs:[{id:'earlier',taskId:t.id,state:'succeeded'},{id:'latest',taskId:t.id,state:'succeeded'}]}});
 assert.equal(p.requests.length,0,'listing summaries never marks reading');await p.action('task',t.id);assert.equal(p.requests.length,0,'rendering alone without visibility never marks reading');assert.match(p.overlay(),/data-readable-report="new"/);assert.doesNotMatch(p.overlay(),/data-readable-report="old"/);
 let observed;const body={dataset:{readableReport:'new',contentVersion:'b'.repeat(64)},closest:()=>null};p.context.IntersectionObserver=class{constructor(callback){observed=callback;}observe(){}unobserve(){}disconnect(){}};p.context.readingTestBody=body;vm.runInContext("document.querySelectorAll=()=>[readingTestBody];observeReportReading()",p.context);
 observed([{target:body,isIntersecting:false}]);assert.equal(p.requests.length,0);
 observed([{target:body,isIntersecting:true}]);assert.equal(p.requests[0].method,'readProjectReport');assert.equal(p.requests[0].input.reportId,'new');assert.equal(p.requests[0].input.contentVersion,'b'.repeat(64));
 await p.answer({error:'offline'});assert.match(p.elements.get('toast').textContent,/阅读状态未保存/);assert.equal(vm.runInContext("state.records.reports.find(r=>r.id==='new').unread",p.context),true);
 observed([{target:body,isIntersecting:true}]);assert.equal(p.requests.length,0,'failed automatic save waits for intentional retry');
 const pending=p.action('report-read','new');await p.answer({value:{}});await pending;
 assert.equal(vm.runInContext("state.records.reports.find(r=>r.id==='new').unread",p.context),false);assert.equal(vm.runInContext("state.records.reports.find(r=>r.id==='old').unread",p.context),true);assert.equal(vm.runInContext('state.tasks[0].unreadResultCount',p.context),1);
 assert.equal(p.requests.length,0,'reading does not issue approval or acceptance');
});




test('coordinator defaults to root deliveries, preserves exact child attention and full records, and supports reversible presentation exceptions',async()=>{
 const p=page(),child={id:'child-delivery',parentTaskId:'root',project:'unassigned',title:'Child delivery',status:'review',runId:'child-run',showInCoordinator:false,canCollapseInCoordinator:true,unreadResultCount:1},root={id:'root',project:'unassigned',title:'User delivery',status:'done',showInCoordinator:true,unreadResultCount:1,childAttention:[{taskId:child.id,runId:'child-run',parentRunId:'old-parent',parentCreatedAt:'2026-10-14T23:00:00Z',state:'partial',node:'PC_AU',summary:'来源缺口'}]},internal={id:'tiny',parentTaskId:'root',project:'unassigned',title:'Internal step',delegationDisplay:'step',status:'done',showInCoordinator:false};
 const data={...snapshot,tasks:[root,child,internal],runs:[{id:'child-run',taskId:child.id,parentRunId:'old-parent',state:'partial',reviewStatus:'pending_user',createdAt:'2026-10-14T23:00:10Z'}]};
 await p.answer({value:data});assert.match(p.content(),/User delivery/);assert.doesNotMatch(p.content(),/data-action="task" data-id="child-delivery"/);assert.match(p.content(),/相关执行中有 1 项/);assert.match(p.content(),/已完成未读 <span>1/);
 await p.action('task','root');assert.match(p.overlay(),/历史执行待核对/);await p.action('attention-open','root');assert.ok(p.overlay().includes(new Date(root.childAttention[0].parentCreatedAt).toLocaleString('zh-CN')));assert.match(p.overlay(),/data-action="schedule-run" data-id="old-parent"/);assert.doesNotMatch(p.overlay(),/data-id="child-run"/);
 await p.action('fullpanel');await p.action('panel-tab','tasks');assert.match(p.content(),/Child delivery/);assert.match(p.content(),/Internal step/);
 await p.action('task',child.id);assert.match(p.overlay(),/在主列表显示/);const pending=p.action('task-presentation',child.id);assert.equal(p.requests[0].method,'setTaskPresentation');assert.equal(p.requests[0].input.visibility,'primary');await p.answer({value:{}});await p.answer({value:{...data,tasks:[root,{...child,showInCoordinator:true},internal]}});await pending;
 await p.action('close');await p.action('home');assert.match(p.content(),/Child delivery/);assert.doesNotMatch(p.content(),/Internal step/);
 const executor=page();await executor.answer({value:{...data,viewContext:{role:'executor',nodeId:'PC_AU'}}});assert.match(executor.content(),/Child delivery/);await executor.action('task',child.id);assert.doesNotMatch(executor.overlay(),/data-action="task-presentation"/);
});


test('workflow transport projects unused historical output without changing selected-run evidence or role scope',async()=>{
 const output={body:'x'.repeat(600000)},makeRun=id=>({workflowRunId:id,runId:'root-'+id,taskId:'task-'+id,definitionRevision:3,definition:{steps:[{stepId:'step',title:'Historical'}]},input:{source:output},dispatches:[{stepId:'step',runId:'child-'+id,taskId:'child-task-'+id}],steps:[{stepId:'step',state:'succeeded',runId:'child-'+id,taskId:'child-task-'+id,reportId:'report-'+id,output,summary:'s'.repeat(800)}]}),snapshot={definitions:[],runs:[makeRun('old'),makeRun('new')],nodes:[{nodeId:'local',state:'online'},{nodeId:'peer',state:'online'}],workspaces:[],models:[],programs:[],taskBindings:[]},api=service({config:{role:'planner',nodeId:'local',nodeDisplayName:'aws-vps'},workflows:{snapshot:()=>snapshot,getRunView:id=>{if(id==='outside-window')return makeRun('outside-window');throw new TaskError('NOT_FOUND','Workflow execution not found');}}});
 const summary=await api.workflowView({workflowRunId:null}),full=await api.workflowView({workflowRunId:'root-old'});
 assert.equal(summary.nodes[0].nodeId,'local');assert.equal(summary.nodes[0].displayName,'aws-vps');assert.equal(full.nodes[0].displayName,'aws-vps');assert.equal(full.nodes[1].displayName,'peer');
 assert.equal((await api.workflowSnapshot()).nodes[0].displayName,'aws-vps');
 assert.equal('output' in summary.runs[0].steps[0],false);assert.deepEqual(summary.runs[0].input,{});assert.deepEqual(summary.runs[0].dispatches,[]);assert.equal(summary.runs[0].steps[0].summary.length,400);assert.equal(summary.runs[0].steps[0].reportId,'report-old');assert.deepEqual(full.runs[0],snapshot.runs[0]);assert.equal('output' in full.runs[1].steps[0],false);await assert.rejects(api.workflowView({workflowRunId:'not-visible'}),error=>error.details.reason==='NOT_FOUND');const outside=await api.workflowView({workflowRunId:'outside-window'});assert.equal(outside.runs.length,3);assert.equal(outside.runs[2].steps[0].output.body.length,600000);assert.equal('output' in snapshot.runs[0].steps[0],true);
 const before=Buffer.byteLength(JSON.stringify(snapshot)),after=Buffer.byteLength(JSON.stringify(summary));assert.ok(before>2000000);assert.ok(after<2000);assert.ok(Buffer.byteLength(JSON.stringify(full))>1000000,'selected output remains complete');
 await assert.rejects(service({config:{role:'executor'},workflows:{snapshot:()=>{throw Error('must not query');}}}).workflowView({workflowRunId:'old'}),error=>error.details.reason==='PLANNER_REQUIRED');
});


test('successful execution labels do not invent a mandatory acceptance requirement',()=>{
 const p=page();assert.equal(vm.runInContext("runResultLabel({state:'succeeded'})",p.context),'执行完成');assert.equal(vm.runInContext("runResultLabel({state:'succeeded',reviewStatus:'pending_user'})",p.context),'执行完成 · 待验收');assert.equal(vm.runInContext("runResultLabel({state:'partial',reviewStatus:'pending_user'})",p.context),'部分交付 · 待验收');assert.equal(vm.runInContext("runResultLabel({state:'succeeded',reviewStatus:'accepted'})",p.context),'已验收');
});

test('workflow return opens the exact historical task Run and report rather than the Task latest',async()=>{
 const p=page(),pr={id:'p',title:'Project',goal:'Goal',messages:[],session:1};p.context.window.__DSH_PROJECT_CONTEXT__={projectId:'p',workflowId:'flow',taskId:'child',runId:'old-run',reportId:'old-report'};
 await p.answer({value:{...snapshot,projects:[pr],tasks:[{id:'child',project:'p',title:'Child',status:'done',runId:'new-run',reportId:'new-report',report:'Wrong latest body'}],runs:[{id:'old-run',taskId:'child',state:'succeeded',createdAt:'2026-10-14T00:00:00Z'},{id:'new-run',taskId:'child',state:'succeeded',createdAt:'2026-10-17T00:00:00Z'}],reports:[{id:'old-report',runId:'old-run',taskId:'child',kind:'result',body:'Pinned historical body'},{id:'new-report',runId:'new-run',taskId:'child',kind:'result',body:'Wrong latest body'}]}});
 assert.match(p.overlay(),/Pinned historical body/);assert.doesNotMatch(p.overlay(),/Wrong latest body/);assert.equal(vm.runInContext('state.overlay.id',p.context),'old-run');assert.equal(vm.runInContext('state.overlay.reportId',p.context),'old-report');
 vm.runInContext("state.overlay.reportId='new-report';renderOverlay()",p.context);assert.match(p.overlay(),/报告不可用/);assert.doesNotMatch(p.overlay(),/Wrong latest body/);
});

test('card hierarchy has project first, compact units, short type and actual device set',async()=>{
 const p=page(),t={id:'root',project:'p',title:'Task title',status:'done',kind:'scheduled',runId:'root-run',workflowBinding:{workflowId:'flow'},executionStartedAt:'2026-10-15T00:00:00Z',executionEndedAt:'2026-10-17T06:33:07Z',unreadResultCount:2};
 await p.answer({value:{...snapshot,projects:[{id:'p',title:'Project first',messages:[]}],tasks:[t],runs:[{id:'root-run',taskId:t.id,executionDriver:'workflow'},{id:'child-a',taskId:'a',parentRunId:'root-run',node:'VPS'},{id:'child-b',taskId:'b',parentRunId:'root-run',node:'MBP'}]}});
 const html=vm.runInContext('boardCard(state.tasks[0])',p.context);assert.ok(html.indexOf('Project first')<html.indexOf('Task title'));assert.match(html,/2 d 06:33:07/);assert.doesNotMatch(html,/7秒|每次触发|按流程阶段执行/);assert.match(html,/周期任务/);assert.match(html,/>多个执行端</);assert.match(html,/board-card-unread/);
 assert.equal(vm.runInContext("elapsedText('2026-10-18T00:00:00Z','2026-10-18T00:00:59Z')",p.context),'0 d 00:00:59');assert.equal(vm.runInContext("elapsedText('2026-10-18T00:00:00Z','2026-10-18T01:00:00Z')",p.context),'0 d 01:00:00');assert.match(vm.runInContext("elapsedText('2026-10-18T00:00:00Z','2026-10-18T00:00:07Z')",p.context),/0 d 00:00:07/);
 assert.equal(vm.runInContext("cardDeviceLabel({deviceLabel:'VPS',runId:'current'})",p.context),'VPS');assert.equal(vm.runInContext("cardDeviceLabel({deviceLabel:'未记录',node:'VPS',runId:null})",p.context),'未记录','planned/candidate device is not execution evidence');
});

test('card task types distinguish project tasks from temporary tasks and preserve specific types',()=>{
 const p=page();
 for(const [task,expected] of [
  [{project:'p'},'项目任务'],
  [{project:'unassigned'},'临时任务'],
  [{},'临时任务'],
  [{project:'p',parentTaskId:'parent'},'独立子任务'],
  [{project:'p',observationOnly:true,parentTaskId:'parent'},'来源任务'],
  [{project:'p',kind:'scheduled',observationOnly:true,parentTaskId:'parent'},'周期任务'],
 ])assert.equal(vm.runInContext('cardTaskType('+JSON.stringify(task)+')',p.context),expected);
});

test('HTML preview is lazy, sandboxed and records reading only after the exact visible iframe loads',async()=>{
 const p=page(),report={id:'html-old',taskId:'task',runId:'old-run',kind:'result',body:'Text alternative',hasHtmlPresentation:true,contentVersion:'a'.repeat(64),unread:true},task={id:'task',title:'HTML task',project:'unassigned',status:'done',runId:'old-run',reportId:report.id,report:report.body};
 await p.answer({value:{...snapshot,tasks:[task],runs:[{id:'old-run',taskId:task.id,state:'succeeded'}],reports:[report]}});await p.action('task',task.id);assert.equal(p.requests.length,0);assert.match(p.overlay(),/data-action="report-preview"/);assert.doesNotMatch(p.overlay(),/<iframe/);
 const pending=p.action('report-preview',report.id);assert.equal(p.requests[0].method,'getProjectReportPresentation');assert.equal(p.requests[0].input.contentVersion,report.contentVersion);await p.answer({value:{reportId:report.id,taskId:task.id,runId:'old-run',contentVersion:report.contentVersion,presentation:{mediaType:'text/html',body:'<h1>Actual HTML</h1><script>parent.attack()</script>'}}});await pending;
 const html=p.overlay();assert.match(html,/<iframe[^>]+sandbox=""[^>]+referrerpolicy="no-referrer"/);assert.match(html,/default-src &#39;none&#39;/);assert.match(html,/&lt;h1&gt;Actual HTML/);assert.doesNotMatch(html,/<script>parent|allow-scripts|allow-same-origin/);assert.equal(p.requests.length,0,'fetching does not mark read');
 let observer;const frame={dataset:{htmlReport:report.id,contentVersion:report.contentVersion},closest:()=>null};p.context.IntersectionObserver=class{constructor(callback){observer=callback;}observe(){}unobserve(){}disconnect(){}};p.context.testHtmlFrame=frame;vm.runInContext('document.querySelectorAll=()=>[testHtmlFrame]',p.context);p.documentEvents.load({target:frame});assert.equal(frame.dataset.readableReport,report.id);observer([{target:frame,isIntersecting:false}]);assert.equal(p.requests.length,0);observer([{target:frame,isIntersecting:true}]);assert.equal(p.requests[0].method,'readProjectReport');assert.equal(p.requests[0].input.reportId,report.id);await p.answer({value:{}});assert.equal(vm.runInContext('state.records.reports[0].unread',p.context),false);
 const bad=p.action('report-preview',report.id);await p.answer({value:{reportId:'wrong-report',taskId:task.id,runId:'old-run',contentVersion:report.contentVersion,presentation:{mediaType:'text/html',body:'WRONG'}}});await bad;assert.match(p.overlay(),/HTML预览暂不可用/);assert.doesNotMatch(p.overlay(),/<iframe|WRONG/);
 await assert.rejects(service({config:{role:'executor'}}).getProjectReportPresentation({reportId:'x',contentVersion:'a'.repeat(64)}),error=>error.details.reason==='PLANNER_REQUIRED');
});

test('project artifact nodes retain the exact report and Run when the Task latest changes',async()=>{
 const p=page(),task={id:'task',title:'Root',project:'p',status:'done',runId:'old-run',reportId:'old-report',report:'Old text',artifact:'Exact old report'},old={id:'old-report',taskId:'task',runId:'old-run',kind:'result',body:'Old text',hasHtmlPresentation:true,contentVersion:'b'.repeat(64),unread:true};
 await p.answer({value:{...snapshot,projects:[{id:'p',title:'Project',messages:[]}],tasks:[task],runs:[{id:'old-run',taskId:'task',state:'succeeded'},{id:'new-run',taskId:'task',state:'succeeded'}],reports:[old,{id:'new-report',taskId:'task',runId:'new-run',kind:'result',body:'New unrelated report'}]}});await p.action('project','p');await p.action('graph-more','p');assert.match(p.content(),/data-action="report" data-id="\{&quot;taskId&quot;:&quot;task&quot;,&quot;runId&quot;:&quot;old-run&quot;,&quot;reportId&quot;:&quot;old-report&quot;\}"/);
 const target=JSON.stringify({taskId:'task',runId:'old-run',reportId:'old-report'});p.seed({...snapshot,projects:[{id:'p',title:'Project',messages:[]}],tasks:[{...task,runId:'new-run',reportId:'new-report',report:'New unrelated report'}],runs:[{id:'old-run',taskId:'task',state:'succeeded'},{id:'new-run',taskId:'task',state:'succeeded'}],reports:[old,{id:'new-report',taskId:'task',runId:'new-run',kind:'result',body:'New unrelated report'}]});await p.action('report',target);assert.match(p.overlay(),/data-action="report-preview" data-id="old-report"/);assert.doesNotMatch(p.overlay(),/New unrelated report/);
 const pending=p.action('report-preview','old-report');assert.equal(p.requests[0].input.reportId,'old-report');await p.answer({value:{reportId:'old-report',taskId:'task',runId:'old-run',contentVersion:old.contentVersion,presentation:{mediaType:'text/html',body:'<h1>Original artifact</h1>'}}});await pending;assert.match(p.overlay(),/Original artifact/);assert.doesNotMatch(p.overlay(),/New unrelated report/);
 p.seed({...snapshot,tasks:[task],runs:[{id:'old-run',taskId:'task',state:'succeeded'}],reports:[old,{id:'supplement',taskId:'task',runId:'old-run',kind:'note',body:'Exact retained material'}]});await p.action('report',JSON.stringify({taskId:'task',runId:'old-run',reportId:'supplement'}));assert.match(p.overlay(),/执行材料/);assert.match(p.overlay(),/Exact retained material/);assert.doesNotMatch(p.overlay(),/New unrelated report/);
});


test('task modules keep visible history in provenance and retain Run materials only in exact Run details',async()=>{
 const p=page(),t={id:'root',project:'unassigned',title:'Root',status:'error',runId:'parent-run',report:'Formal result',reportId:'result',description:'Requirements',canRunDirect:true},child={id:'child',project:'unassigned',title:'Child activity',parentTaskId:t.id,parentRunId:'parent-run',runId:'child-run',status:'error'};
 await p.answer({value:{...snapshot,tasks:[t,child],runs:[{id:'parent-run',taskId:t.id,state:'partial',diagnosticReport:{id:'diag',body:'Detailed diagnosis'},inputSnapshot:{description:t.description,notes:[{id:'note',body:'Supplemental note'}]}},{id:'child-run',taskId:child.id,parentRunId:'parent-run',state:'partial'}],reports:[{id:'result',taskId:t.id,runId:'parent-run',kind:'result',body:t.report}]}});
 await p.action('task',t.id);let html=p.overlay(),last=-1;for(const group of ['result','timeline','related','technical']){const index=html.indexOf('data-detail-group="'+group+'"');assert.ok(index>last,group);last=index;}assert.doesNotMatch(html,/data-recursive-task=/);assert.match(html,/data-action="direct-task-run"/);assert.match(html,/data-action="report-retry-settings"/);assert.doesNotMatch(html,/Supplemental note|Detailed diagnosis/);assert.doesNotMatch(html.split('data-detail-group="process"')[0],/Detailed diagnosis/);
 await p.action('schedule-run','parent-run');html=p.overlay();assert.match(html,/data-recursive-task="child"/);assert.match(html,/Detailed diagnosis/);assert.match(html,/Supplemental note/);
});

test('HTML failure keeps a classified diagnostic and explicit retry recovers the same exact report without reading it',async()=>{
 const p=page(),report={id:'report',taskId:'t',runId:'r',kind:'result',body:'Text',hasHtmlPresentation:true,contentVersion:'c'.repeat(64),unread:false};await p.answer({value:{...snapshot,tasks:[{id:'t',project:'unassigned',title:'Task',status:'done',runId:'r',report:report.body,reportId:report.id}],runs:[{id:'r',taskId:'t',state:'succeeded'}],reports:[report]}});await p.action('task','t');
 let pending=p.action('report-preview',report.id);await p.answer({error:'PRIVATE TRANSPORT DETAIL',errorCode:'client/timeout'});await pending;assert.match(p.overlay(),/data-preview-error="client\/timeout"/);assert.match(p.overlay(),/请求超时/);assert.doesNotMatch(p.overlay(),/PRIVATE TRANSPORT DETAIL/);
 for(const code of ['gateway/internal','client/service-unavailable']){pending=p.action('report-preview',report.id);await p.answer({error:'PRIVATE ENDPOINT DETAILS',errorCode:code});await pending;assert.ok(p.overlay().includes('data-preview-error="'+code+'"'));assert.match(p.overlay(),/刷新页面/);assert.doesNotMatch(p.overlay(),/PRIVATE ENDPOINT DETAILS/);}
 pending=p.action('report-preview',report.id);assert.equal(p.requests[0].input.reportId,report.id);await p.answer({value:{reportId:report.id,taskId:'t',runId:'r',contentVersion:report.contentVersion,presentation:{mediaType:'text/html',body:'<h1>Recovered exact report</h1>'}}});await pending;assert.match(p.overlay(),/Recovered exact report/);assert.doesNotMatch(p.overlay(),/HTML预览暂不可用|data-preview-error/);assert.equal(p.requests.length,0);assert.equal(vm.runInContext('state.records.reports[0].unread',p.context),false);
});


test('project results show at most five exact delivery reports before process and never inline HTML or read summaries',async()=>{
 const p=page(),project={id:'p',title:'Project',goal:'Project objective',next:'Continue',messages:[]},root={id:'root',project:'p',title:'Delivery',status:'done',runId:'r6'},internal={id:'internal',project:'p',parentTaskId:'root',title:'Internal child',showInCoordinator:false,status:'done'},promoted={id:'promoted',project:'p',parentTaskId:'root',title:'Independent delivery',showInCoordinator:true,status:'done'};
 const runs=Array.from({length:7},(_,i)=>({id:'r'+i,taskId:'root',state:'succeeded',createdAt:'2026-10-'+String(10+i).padStart(2,'0')+'T00:00:00Z'}));runs.push({id:'internal-run',taskId:internal.id,state:'succeeded',createdAt:'2026-10-18T00:00:00Z'},{id:'promoted-run',taskId:promoted.id,state:'succeeded',createdAt:'2026-10-17T00:00:00Z'});
 const reports=runs.map((r,i)=>({id:'report'+i,taskId:r.taskId,runId:r.id,kind:'result',title:'Report '+i,body:'Summary '+i,hasHtmlPresentation:true,unread:true,contentVersion:'d'.repeat(64)}));reports.push({id:'note',taskId:'root',runId:'r6',kind:'note',body:'Supplemental only'});
 await p.answer({value:{...snapshot,projects:[project],tasks:[root,internal,promoted],runs,reports}});await p.action('project','p');const html=p.content(),results=html.split('data-detail-group="result"')[1].split('data-detail-group="process"')[0];assert.match(html,/项目概览/);assert.ok(html.indexOf('Project objective')<html.indexOf('data-detail-group="result"'));assert.equal((results.match(/data-action="report"/g)||[]).length,5);assert.match(results,/Report 8/);assert.doesNotMatch(results,/Internal child|Supplemental only|<iframe|data-readable-report/);assert.match(results,/&quot;runId&quot;:&quot;r6&quot;,&quot;reportId&quot;:&quot;report6&quot;/);assert.equal(p.requests.length,0);
 p.seed({...snapshot,projects:[project],tasks:[{...root,runId:'different-latest'},internal,promoted],runs,reports});await p.action('report',JSON.stringify({taskId:'root',runId:'r6',reportId:'report6'}));assert.match(p.overlay(),/Summary 6/);assert.doesNotMatch(p.overlay(),/Summary 0/);assert.equal(p.requests.length,0);
 const empty=page();await empty.answer({value:{...snapshot,projects:[project],tasks:[internal],runs:[runs[7]],reports:[reports[7]]}});await empty.action('project','p');assert.match(empty.content(),/尚无交付结果/);
});

test('historical attention paginates exact parent Runs, preserves pages during poll and overlay redraw, and clamps shrinking groups',async()=>{
 const p=page(),root={id:'attention-root',project:'unassigned',title:'Root',status:'done',runId:'latest',childAttention:[]},other={id:'another-root',project:'unassigned',title:'Another task',status:'queued'};
 const parents=Array.from({length:12},(_,i)=>({id:'parent-'+i,taskId:root.id,state:'partial',createdAt:'2026-10-'+String(i+1).padStart(2,'0')+'T00:00:00Z'}));
 const children=Array.from({length:14},(_,i)=>({id:'child-run-'+i,taskId:'child',state:'partial',parentRunId:'parent-'+(i<12?i:0)}));
 root.childAttention=children.map((r,i)=>({taskId:'child',runId:r.id,parentRunId:r.parentRunId,parentCreatedAt:parents.find(parent=>parent.id===r.parentRunId).createdAt,summary:'Exact issue '+i}));
 const data={...snapshot,tasks:[root,other,{id:'child',project:'unassigned',parentTaskId:root.id,title:'Internal child',status:'review'}],runs:[...parents,{id:'latest',taskId:root.id,state:'succeeded'},...children]},section=()=>p.overlay().match(/<section class="detail-section child-attention">([\s\S]*?)<\/section>/)?.[1]||'',changePage=(delta)=>p.action('attention-page',JSON.stringify({taskId:root.id,delta}));
 await p.answer({value:structuredClone(data)});await p.action('task',root.id);assert.equal(section(),'');await p.action('attention-open',root.id);let html=section();assert.match(html,/涉及 12 次执行，共 14 项/);assert.equal((html.match(/data-action="schedule-run"/g)||[]).length,5);assert.match(html,/1 \/ 3/);assert.match(html,/data-id="parent-11"/);assert.doesNotMatch(html,/data-id="parent-6"|data-id="child-run/);
 await changePage(1);assert.match(section(),/2 \/ 3/);assert.match(section(),/data-id="parent-6"/);assert.doesNotMatch(section(),/data-id="parent-11"/);
 let pending=p.startPoll();await p.answer({value:structuredClone(data)});await pending;await p.action('detail-fullscreen');assert.match(section(),/2 \/ 3/);
 await p.action('schedule-run','parent-6');assert.match(p.overlay(),/data-run-id="parent-6"/);assert.match(p.overlay(),/Exact issue 6/);assert.doesNotMatch(p.overlay(),/Exact issue 7|data-run-id="latest"/);await p.action('close');assert.match(section(),/2 \/ 3/);
 await p.action('task',other.id);assert.doesNotMatch(p.overlay(),/attention-pagination/);await p.action('close');assert.match(section(),/2 \/ 3/);
 await changePage(1);assert.match(section(),/3 \/ 3/);assert.equal((section().match(/data-action="schedule-run"/g)||[]).length,2);assert.match(section(),/3 项待核对/);assert.match(section(),/data-action="attention-page"[^>]+delta&quot;:1[^>]+disabled/);
 const shrink=structuredClone(data);shrink.tasks[0].childAttention=shrink.tasks[0].childAttention.filter(row=>Number(row.parentRunId.split('-')[1])<6);pending=p.startPoll();await p.answer({value:shrink});await pending;assert.match(section(),/2 \/ 2/);assert.equal((section().match(/data-action="schedule-run"/g)||[]).length,1);assert.match(section(),/data-id="parent-0"/);
 shrink.tasks[0].childAttention=[];pending=p.startPoll();await p.answer({value:shrink});await pending;assert.equal(section(),'');pending=p.startPoll();await p.answer({value:structuredClone(data)});await pending;assert.match(section(),/1 \/ 3/);assert.equal(p.requests.length,0);
});

test('attention keeps missing-parent hints and complete records access without inventing a group or extra paginator',async()=>{
 const p=page(),root={id:'unknown-parent',project:'unassigned',title:'Root',status:'done',childAttention:[{taskId:'child',runId:'child-run',parentRunId:null,summary:'Unknown original parent'}]};await p.answer({value:{...snapshot,tasks:[root,{id:'child',project:'unassigned',parentTaskId:root.id,title:'Unbound child record',status:'review'}]}});await p.action('task',root.id);await p.action('attention-open',root.id);assert.match(p.overlay(),/1 项未记录所属执行/);assert.match(p.overlay(),/data-action="fullpanel"/);assert.doesNotMatch(p.overlay(),/attention-pagination|data-action="attention-page"|data-id="child-run"/);await p.action('fullpanel');assert.equal(vm.runInContext('state.view',p.context),'fullpanel');await p.action('panel-tab','tasks');assert.match(p.content(),/Unbound child record/);await p.action('nav-back');assert.match(p.overlay(),/1 项未记录所属执行/);
 const groups=Array.from({length:5},(_,i)=>({parentRunId:'r'+i,taskId:'child',runId:'c'+i,parentCreatedAt:'2026-10-18T00:00:00Z'}));const pending=p.startPoll();await p.answer({value:{...snapshot,tasks:[{...root,childAttention:groups}]}});await pending;assert.doesNotMatch(p.overlay(),/attention-pagination/);assert.match(p.overlay(),/部分所属执行记录未包含在当前视图/);assert.match(p.overlay(),/data-action="fullpanel"/);assert.match(p.overlay(),/data-action="schedule-run" data-id="r0"/);assert.equal(p.requests.length,0);
});

test('queued inbox tasks remain waiting rather than running and expose redispatch context',async()=>{
 const p=page();await p.answer({value:{...snapshot,tasks:[{id:'waiting',project:'unassigned',title:'Queued request',status:'queued',stateLabel:'等待执行端接收',dispatchState:'inbox'}]}});assert.match(p.content(),/等待执行端接收/);await p.action('task','waiting');assert.match(p.overlay(),/等待可接单的执行端/);assert.doesNotMatch(p.overlay(),/>执行中</);assert.match(p.overlay(),/重新执行/);assert.match(p.overlay(),/执行请求状态/);
});


test('result attention entry selects visible provenance history, preserves both filters and uses accessible size icons',async()=>{
 const p=page(),t={id:'root',project:'unassigned',title:'Root',status:'done',runId:'r7',report:'Latest formal result',reportId:'report7',childAttention:[{parentRunId:'r0',taskId:'child',runId:'cr',summary:'Old exact gap'}]},runs=Array.from({length:8},(_,i)=>({id:'r'+i,taskId:t.id,state:'succeeded',createdAt:'2026-10-18T0'+i+':00:00Z'})),reports=runs.map((r,i)=>({id:'report'+i,taskId:t.id,runId:r.id,kind:'result',body:i===7?t.report:'Hidden old report '+i}));
 await p.answer({value:{...snapshot,tasks:[t],runs,reports}});await p.action('task',t.id);let html=p.overlay(),result=html.split('data-detail-group="result"')[1].split('data-detail-group="timeline"')[0],process=html.split('data-detail-group="timeline"')[1].split('data-detail-group="related"')[0],tech=html.split('data-detail-group="technical"')[1];
 assert.match(result,/Latest formal result|data-action="report-open"/);assert.match(result,/data-action="attention-open"/);assert.doesNotMatch(result,/data-action="schedule-run" data-id="r0"/);assert.doesNotMatch(process,/执行历史|历史执行待核对|Hidden old report/);assert.match(tech,/执行历史/);assert.doesNotMatch(tech,/Hidden old report/);assert.ok(tech.indexOf('执行历史')<tech.indexOf('<details'));assert.match(html,/<button class="icon-btn" data-action="detail-fullscreen" title="放大" aria-label="放大详情"><svg/);
 let scrolled=0;p.context.document.querySelectorAll=()=>[{dataset:{historyTask:t.id},scrollIntoView:()=>scrolled++}];await p.action('attention-open',t.id);assert.equal(scrolled,1);assert.match(p.overlay(),/data-action="history-filter"[^>]+filter&quot;:&quot;attention&quot;[^>]+aria-pressed="true"/);assert.match(p.overlay(),/data-action="schedule-run" data-id="r0"/);
 await p.action('history-filter',JSON.stringify({taskId:t.id,filter:'all'}));await p.action('history-older',t.id);assert.match(p.overlay(),/当前第 2 \/ 2 页/);await p.action('attention-open',t.id);await p.action('history-filter',JSON.stringify({taskId:t.id,filter:'all'}));assert.match(p.overlay(),/当前第 2 \/ 2 页/);await p.action('detail-fullscreen');assert.match(p.overlay(),/title="缩小" aria-label="缩小详情"/);
 await p.action('schedule-run','r0');assert.match(p.overlay(),/Hidden old report 0/);assert.doesNotMatch(p.overlay(),/Latest formal result/);
});

const executorSnapshot={...snapshot,runs:[],viewCapabilities:{planner:false,executor:true},viewContext:{role:'executor',scope:'local',nodeId:'mbp',pollState:'failed',queueObservedAt:'2026-10-22T01:00:00Z',heartbeat:{state:'acknowledged'},unresolvedClaims:[{commandId:'claim-command',runId:'claim-run',state:'uncertain'}]}};
test('executor view stays local while disconnected and cannot select an absent scheduler identity',async()=>{
 const p=page();await p.answer({value:executorSnapshot});
 assert.match(p.content(),/data-id="planner"[^>]*disabled/);assert.match(p.content(),/data-id="executor" aria-pressed="true"/);
 assert.match(p.content(),/本机没有记录不能证明调度端没有任务/);assert.match(p.content(),/领取记录提醒/);assert.match(p.content(),/心跳已确认/);
 await p.action('task-view','planner');assert.equal(p.requests.length,0);
 const poll=p.startPoll();assert.equal(p.requests[0].input.view,'executor');assert.equal(p.requests[0].input.presentation,'all');await p.answer({value:executorSnapshot});await poll;
 assert.match(p.content(),/data-id="executor" aria-pressed="true"/);
});
test('both identities switch read views without settings writes and retain selection on refresh',async()=>{
 const p=page();await p.answer({value:{...snapshot,viewContext:{role:'planner'},viewCapabilities:{planner:true,executor:true}}});
 const switching=p.action('task-view','executor');assert.equal(p.requests[0].method,'taskBoard');assert.equal(p.requests[0].input.view,'executor');
 await p.answer({value:{...executorSnapshot,viewCapabilities:{planner:true,executor:true}}});await switching;
 assert.match(p.content(),/data-id="executor" aria-pressed="true"/);assert.doesNotMatch(p.content(),/data-id="planner"[^>]*disabled/);
 const poll=p.startPoll();assert.equal(p.requests[0].input.view,'executor');await p.answer({error:'local read failure'});await poll;
 assert.match(p.content(),/保留上次/);assert.match(p.content(),/data-id="executor" aria-pressed="true"/);
});
test('explicit unavailable activity capability disables its view without changing central identity',async()=>{
 const p=page();await p.answer({value:{...snapshot,viewContext:{role:'planner'},viewCapabilities:{planner:true,executor:false}}});
 assert.match(p.content(),/data-id="executor"[^>]*disabled/);await p.action('task-view','executor');assert.equal(p.requests.length,0);
});

test('cold central failure can switch to local activity and back without a device role',async()=>{
 const p=page();await p.answer({error:'Central offline',errorCode:'CENTRAL_UNAVAILABLE'});
 assert.match(p.content(),/本机活动/);
 const local=p.action('task-view','executor');assert.equal(p.requests.length,1);assert.equal(p.requests[0].input.view,'executor');
 await p.answer({value:{...snapshot,viewContext:{role:'executor',scope:'local'},viewCapabilities:{planner:true,executor:true}}});await local;
 const central=p.action('task-view','planner');assert.equal(p.requests.length,1);assert.equal(p.requests[0].input.view,'planner');
 await p.answer({value:{...snapshot,viewContext:{role:'planner'},viewCapabilities:{planner:true,executor:true}}});await central;
});


test('failed completion exposes its reason and a return-only retry control',()=>{
 const p=page();
 const html=vm.runInContext('resultReturnStatus({id:"returned-task",checkin:{returnDelivery:{state:"failed",reason:"原会话连续三次未回信"}}})',p.context);
 assert.match(html,/原会话回信需处理/);assert.match(html,/连续三次/);assert.match(html,/data-action="task-return-retry"/);assert.match(html,/保留原事件/);
 assert.equal(vm.runInContext('resultReturnStatus({id:"cancelled-task",checkin:{returnDelivery:null}})',p.context),'','historical delivery failures have no actionable retry panel');
});

test('responsibility filters distinguish explicit user blockers, coordinator handling and unreviewed failures',async()=>{
 const p=page(),rows=[['human','needs_user','Restore the workspace grant'],['working','coordinator','Coordinator arranging revision'],['resolved','resolved','Verified follow-up task'],['unknown','unreviewed','No current declaration']].map(([id,state,summary])=>({id,title:'Task '+id,project:'unassigned',status:'error',checkin:{responsibility:{state,summary}}}));
 await p.answer({value:{...snapshot,tasks:rows}});
 assert.match(p.content(),/需要你/);assert.match(p.content(),/待调度核对/);
 for(const [id,state]of [['human','needs_user'],['working','coordinator'],['resolved','resolved'],['unknown','unreviewed']]){
  await p.action('responsibility-filter',state);assert.match(p.content(),new RegExp('Task '+id));
  for(const other of rows.filter(t=>t.id!==id))assert.doesNotMatch(p.content(),new RegExp('Task '+other.id));
  await p.action('task',id);assert.match(p.overlay(),new RegExp(rows.find(t=>t.id===id).checkin.responsibility.summary));await p.action('close');
 }
});

test('task details expose original owner and actual execution sessions with node-safe navigation',async()=>{
 const p=page(),task={id:'trace',title:'Trace task',project:'unassigned',status:'error',checkin:{owner:{kind:'session',nodeId:'MBP',sessionId:'owner-session',cwd:'/work',model:'owner-model'}}};
 await p.answer({value:{...snapshot,viewContext:{nodeId:'MBP'},tasks:[task],runs:[{id:'r',taskId:'trace',node:'PC_AU',state:'failed',executionDriver:'dsh',model:'worker-model',sessionIds:['worker-session']}],attempts:[{taskId:'trace',runId:'r',nodeId:'PC_AU',sessionId:'worker-session',state:'settled'}]}});await p.action('task','trace');
 assert.match(p.overlay(),/原负责会话/);assert.match(p.overlay(),/owner-session/);assert.match(p.overlay(),/执行会话/);assert.match(p.overlay(),/worker-session/);assert.match(p.overlay(),/请在 PC_AU 的 DSH/);
 assert.equal((p.overlay().match(/data-action="task-session-open"/g)||[]).length,1);
 const open=p.action('task-session-open',JSON.stringify({taskId:'trace',nodeId:'MBP',sessionId:'owner-session'}));assert.equal(p.requests[0].method,'projectOpenTaskSession');await p.answer({value:{opened:true}});await open;
});

test('executor activity offers read-only navigation to proven native sessions in the local snapshot',async()=>{
 const p=page(),task={id:'local-task',title:'Local T19',project:'unassigned',status:'error',runId:'local-run',source:'local-recovery',report:'TIMEOUT'};
 await p.answer({value:{...snapshot,viewContext:{nodeId:'MBP',role:'executor',scope:'local'},viewCapabilities:{planner:true,executor:true},tasks:[task],runs:[{id:'local-run',taskId:task.id,node:'MBP',executionDriver:'dsh',sessionIds:['actual-session'],state:'failed',status:'error'}]}});
 await p.action('task',task.id);assert.match(p.overlay(),/执行会话/);assert.match(p.overlay(),/打开原生会话/);
 const open=p.action('task-session-open',JSON.stringify({view:'executor',taskId:task.id,nodeId:'MBP',sessionId:'actual-session'}));
 assert.equal(p.requests[0].method,'projectOpenTaskSession');assert.equal(p.requests[0].input.view,'executor');await p.answer({value:{opened:true}});await open;
});

test('follow-up and task filters form independent complete partitions and intersect without clearing each other',async()=>{
 const p=page(),statuses=['error','review','running','draft','queued','cancelling','accepted','done','handled','cancelled','archived','observed'],responsibilities=['needs_user','coordinator','unreviewed','resolved','none'];
 const rows=statuses.flatMap(status=>responsibilities.map(kind=>({id:status+'-'+kind,title:status+' '+kind,project:'p',status,unreadResultCount:['accepted','done'].includes(status)?1:0,...(kind==='none'?{}:{checkin:{responsibility:{state:kind,summary:'Explicit handling statement'}}})})));
 await p.answer({value:{...snapshot,tasks:rows}});
 const cards=()=>[...p.content().matchAll(/data-dom-key="task:([^"]+)"/g)].map(m=>m[1]);
 const group=label=>p.content().split('role="group" aria-label="'+label+'"')[1].split('</section>')[0];
 const counts=legend=>[...group(legend).matchAll(/<b>(\d+)<\/b>/g)].map(m=>Number(m[1]));
 for(const legend of ['跟进状态','任务状态']){const [total,...categories]=counts(legend);assert.equal(total,rows.length);assert.equal(categories.reduce((a,b)=>a+b,0),rows.length);}
 await p.action('responsibility-filter','needs_user');assert.equal(cards().length,statuses.length);assert.ok(cards().every(id=>id.endsWith('-needs_user')));
 await p.action('filter','error');assert.deepEqual(cards(),['error-needs_user']);
 assert.equal(vm.runInContext('state.responsibilityFilter',p.context),'needs_user');
 await p.action('filter','all');assert.equal(cards().length,statuses.length);assert.equal(vm.runInContext('state.responsibilityFilter',p.context),'needs_user');
 await p.action('filter','done');await p.action('responsibility-filter','all');assert.equal(cards().length,responsibilities.length);assert.ok(cards().every(id=>id.startsWith('done-')));
 await p.action('responsibility-filter','none');assert.deepEqual(cards(),['done-none']);assert.match(p.content(),/未声明/);
 await p.action('filter','all');assert.equal(cards().length,statuses.length);
 await p.action('unread-only');assert.deepEqual(cards().sort(),['accepted-none','done-none']);
 await p.action('filter','error');assert.equal(cards().length,0);assert.match(p.content(),/当前筛选没有任务/);assert.equal(vm.runInContext('state.unreadOnly',p.context),true);
 await p.action('unread-only');assert.deepEqual(cards(),['error-none']);
 assert.equal(counts('跟进状态')[0],rows.length,'Counts retain the project scope rather than the selected intersection');
});

test('project scope, full panel and task navigation restore both dimensions and the independent unread choice',async()=>{
 const p=page(),project={id:'p',title:'Project',goal:'Goal',session:1,canChat:true,messages:[]},t={id:'target',title:'Target',project:'p',status:'done',unreadResultCount:1,checkin:{responsibility:{state:'resolved',summary:'Verified prior result'}}};
 await p.answer({value:{...snapshot,projects:[project],tasks:[t,{id:'other',title:'Other',project:'other',status:'done'}]}});
 await p.action('responsibility-filter','resolved');await p.action('filter','done');await p.action('unread-only');
 await p.action('pick-project');await p.action('scope-select','p');
 for(const [field,value]of [['filter','done'],['responsibilityFilter','resolved'],['unreadOnly',true],['scope','p']])assert.equal(vm.runInContext('state.'+field,p.context),value);
 await p.action('task',t.id);await p.action('nav-back');
 await p.action('fullpanel');await p.action('filter','all');await p.action('return');
 for(const [field,value]of [['filter','done'],['responsibilityFilter','resolved'],['unreadOnly',true],['scope','p']])assert.equal(vm.runInContext('state.'+field,p.context),value);
 await p.action('project','p');await p.action('home');
 assert.equal(vm.runInContext('state.responsibilityFilter',p.context),'resolved');assert.equal(vm.runInContext('state.unreadOnly',p.context),true);
});


test('partial cards preserve attention while distinguishing execution failure and resolve display names without changing node IDs',async()=>{
 const p=page(),partial={id:'partial-card',project:'unassigned',title:'Partial daily',status:'error',runState:'partial',stateLabel:'部分完成 · 报告已生成',runId:'partial-run',reportId:'partial-report'};
 await p.answer({value:{...snapshot,nodes:[{nodeId:'local',displayName:'aws-vps',state:'online'}],tasks:[partial,{id:'failed-card',project:'unassigned',title:'Failed work',status:'error',runState:'failed',stateLabel:'执行失败',runId:'failed-run'}],runs:[{id:'partial-run',taskId:partial.id,node:'local',state:'partial'},{id:'failed-run',taskId:'failed-card',node:'unknown-node',state:'failed'}]}});
 assert.match(p.content(),/aria-label="需处理"/);assert.match(p.content(),/部分完成 · 报告已生成/);assert.match(p.content(),/执行失败/);assert.doesNotMatch(p.content(),/执行异常/);
 assert.equal(vm.runInContext("cardDeviceLabel(state.tasks[0])",p.context),'aws-vps');
 await p.action('task',partial.id);assert.equal(vm.runInContext("state.records.runs[0].node",p.context),'local');
 assert.equal(vm.runInContext("cardDeviceLabel(state.tasks[1])",p.context),'unknown-node');
 assert.equal(vm.runInContext("nodeDisplayName('local')",p.context),'aws-vps');
 assert.equal(vm.runInContext("nodeDisplayName('<unregistered>')",p.context),'<unregistered>');
 vm.runInContext("state.records.nodes[0].displayName='';",p.context);
 assert.equal(vm.runInContext("nodeDisplayName('local')",p.context),'local');
});


test('global Tasks navigation clears project scope and filters while Back preserves its exact origin',async()=>{
 const p=page(),project={id:'p',title:'Project',goal:'Goal',session:1,canChat:true,messages:[]};
 await p.answer({value:{...snapshot,projects:[project],tasks:[{id:'owned',title:'Project work',project:'p',status:'done'},{id:'outside',title:'Other project work',project:'other',status:'running'}]}});
 await p.action('pick-project');await p.action('scope-select','p');await p.action('filter','done');
 assert.match(p.content(),/查看全部项目任务/);
 await p.action('projects');await p.action('project','p');await p.action('global-tasks');
 assert.equal(vm.runInContext('state.view',p.context),'hub');assert.equal(vm.runInContext('state.scope',p.context),'all');assert.equal(vm.runInContext('state.filter',p.context),'all');
 assert.match(p.content(),/Other project work/);assert.match(p.content(),/data-action="global-tasks" aria-current="page"/);
 await p.action('nav-back');assert.equal(vm.runInContext('state.view',p.context),'project-detail');
 await p.action('task','owned');assert.doesNotMatch(p.overlay(),/主列表呈现|收至执行详情|仅在所属执行中显示/);
});


test('project tasks keep a persistent entry and multi-session timelines return through the exact task and project',async()=>{
 const p=page(),project={id:'timeline-project',title:'Timeline project',goal:'Keep session ownership',stage:'Active'},a={id:'timeline-a',project:project.id,title:'Task A',status:'done'},b={id:'timeline-b',project:project.id,title:'Task B',status:'running'};
 const sessions=Array.from({length:24},(_,i)=>({nodeId:i===0?'other':'local',sessionId:'session-'+i,source:i===0,native:i!==1,runCount:1,latestRunId:'timeline-run-'+i,latestRunState:'succeeded',firstSeenAt:'2026-01-01T00:00:00Z'})),runs=sessions.map((row,i)=>({id:row.latestRunId,taskId:a.id,state:'succeeded',createdAt:row.firstSeenAt}));
 await p.answer({value:{...snapshot,projects:[project],tasks:[a,b],runs,taskSessions:{[a.id]:sessions,[b.id]:[]}}});await p.action('projects');await p.action('project',project.id);
 assert.match(p.content(),/data-action="task-timeline" data-id="timeline-a"/);assert.match(p.content(),/已完成 1 \/ 共 2 项任务/);
 await p.action('task-timeline',a.id);assert.match(p.overlay(),/任务时间线 · 24 个会话/);assert.match(p.overlay(),/请在 other 的 DSH/);assert.match(p.overlay(),/外部载体/);assert.doesNotMatch(p.overlay(),/session-23/);
 await p.action('task-sessions-page',JSON.stringify({id:a.id,delta:1}));assert.match(p.overlay(),/session-23/);assert.doesNotMatch(p.overlay().split('data-detail-group="related"')[0],/会话 session-0</);
 await p.action('schedule-run','timeline-run-23');assert.match(p.overlay(),/本次执行结果/);await p.action('close');assert.match(p.overlay(),/任务时间线 · 24 个会话/);assert.match(p.overlay(),/session-23/);
 await p.action('close');assert.match(p.content(),/Timeline project/);assert.equal(p.overlay(),'');await p.action('task-timeline',b.id);assert.match(p.overlay(),/尚无已关联的会话/);assert.doesNotMatch(p.overlay(),/session-23|任务时间线 · 24/);
});
test('a project task with one native session opens the official timeline directly and exposes disabled-plugin feedback',async()=>{
 const p=page(),project={id:'single-project',title:'Project',goal:'Goal'},task={id:'single-task',project:project.id,title:'Single session task',status:'running'},ref={nodeId:'local',sessionId:'single-native',native:true,source:false,runCount:7};
 await p.answer({value:{...snapshot,projects:[project],tasks:[task],taskSessions:{[task.id]:[ref]}}});await p.action('project',project.id);
 const opened=p.action('task-timeline',task.id);await new Promise(resolve=>setImmediate(resolve));assert.equal(p.requests[0].method,'projectOpenTaskTimeline');assert.equal(p.requests[0].input.sessionId,ref.sessionId);assert.equal(p.requests[0].input.projectId,project.id);
 await p.answer({value:{opened:false,message:'官方 Timeline 未启用'}});await opened;assert.match(p.overlay(),/官方 Timeline 未启用/);assert.match(p.overlay(),/此任务只有一个会话/);assert.doesNotMatch(p.overlay(),/任务时间线 · 1|已创建执行请求/);
});

test('a single external session never promises an official DSH timeline',async()=>{
 const p=page(),t={id:'external-only',project:'unassigned',title:'External task',status:'done'};
 await p.answer({value:{...snapshot,tasks:[t],taskSessions:{[t.id]:[{nodeId:'local',sessionId:'external-thread',native:false,source:false,runCount:1}]}}});await p.action('task',t.id);
 assert.match(p.overlay(),/此会话不提供官方时间线/);assert.doesNotMatch(p.overlay(),/直接使用该会话的官方 Timeline|data-action="task-session-timeline"/);
});


test('task results precede the unified timeline while dispatch repair and run controls remain available without sessions',async()=>{
 const p=page(),t={id:'repair-task',project:'unassigned',title:'Repair task',status:'error',canRunDirect:true,canRepair:true,dispatchIssue:{kind:'needs_action',code:'TEMPORARY_CONTEXT_REQUIRED',action:'repair_context'},description:'Keep requirements'};
 await p.answer({value:{...snapshot,tasks:[t],taskSessions:{[t.id]:[]}}});await p.action('task',t.id);const html=p.overlay(),result=html.indexOf('data-detail-group="result"'),timeline=html.indexOf('data-detail-group="timeline"'),related=html.indexOf('data-detail-group="related"');
 assert.ok(result<timeline&&timeline<related);assert.doesNotMatch(html,/data-detail-group="process"|task-path|项目、任务与时间线/);const body=html.slice(timeline,related);assert.match(body,/尚无已关联的会话/);assert.match(body,/data-action="task-repair"/);assert.match(body,/data-action="direct-task-run"/);assert.match(html,/Keep requirements/);
});


test('switching from a scoped project to local activity reads the unfiltered executor board first',async()=>{
 const p=page(),project={id:'scoped-project',title:'Scoped project',goal:'Keep this origin on read failure'};
 await p.answer({value:{...snapshot,projects:[project],viewCapabilities:{planner:true,executor:true}}});await p.action('project',project.id);
 vm.runInContext("Object.assign(state,{scope:'scoped-project',filter:'error',responsibilityFilter:'needs_user',unreadOnly:true,search:'old query'})",p.context);
 const switching=p.action('task-view','executor');assert.equal(p.requests[0].method,'taskBoard');assert.equal(p.requests[0].input.view,'executor');assert.equal(p.requests[0].input.project.kind,'all');assert.equal(p.requests[0].input.responsibility,'all');assert.equal(p.requests[0].input.unreadCompletedOnly,false);assert.ok(p.requests[0].input.columns.length>1);
 await p.answer({value:{...executorSnapshot,viewCapabilities:{planner:true,executor:true}}});await switching;assert.equal(vm.runInContext('state.view',p.context),'hub');assert.match(p.content(),/data-id="executor" aria-pressed="true"/);assert.equal(p.requests.length,0);
});

test('failed identity switching retains the project origin and its filters for the next read',async()=>{
 const p=page(),project={id:'retain-project',title:'Retain this project',goal:'Restore after unavailable local read'};
 await p.answer({value:{...snapshot,projects:[project],viewCapabilities:{planner:true,executor:true}}});await p.action('project',project.id);
 vm.runInContext("Object.assign(state,{scope:'retain-project',filter:'error',search:'retained'})",p.context);
 const switching=p.action('task-view','executor');await p.answer({error:'Local unavailable'});await switching;
 assert.equal(vm.runInContext('state.taskView',p.context),'planner');assert.equal(vm.runInContext('state.view',p.context),'project-detail');assert.equal(vm.runInContext('state.scope',p.context),project.id);assert.equal(vm.runInContext('state.filter',p.context),'error');assert.equal(vm.runInContext('state.search',p.context),'retained');
 const poll=p.startPoll();assert.equal(p.requests[0].method,'projectDetail');assert.equal(p.requests[0].input.view,'planner');await p.answer({value:{...snapshot,projects:[project],viewCapabilities:{planner:true,executor:true}}});await poll;assert.match(p.content(),/Retain this project/);
});
