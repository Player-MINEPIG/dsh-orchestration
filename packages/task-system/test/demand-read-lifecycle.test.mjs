import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

function fixture(kind='project',landing) {
  const listeners = new Map(), documentListeners = new Map(), timers = new Map(), elements = new Map(), requests=[],answered=new Set();
  let serial=0;
  const element=id=>{if(!elements.has(id))elements.set(id,{innerHTML:'',textContent:'',hidden:true,dataset:{},style:{},classList:{add(){},remove(){},toggle(){},contains(){return false;}},setAttribute(){},removeAttribute(){},handlers:new Map(),addEventListener(name,listener){this.handlers.set(name,listener);},setPointerCapture(){},releasePointerCapture(){},querySelector(){return null;},querySelectorAll(){return [];},getBoundingClientRect(){return {width:100,height:100,left:0,top:0};},focus(){}});return elements.get(id);};
  const parent={postMessage:message=>requests.push(message)};
  const add=(map,name,listener)=>map.set(name,[...(map.get(name)||[]),listener]);
  const document={documentElement:element('root'),body:element('body'),visibilityState:'visible',activeElement:{tagName:'BODY'},querySelector:()=>null,querySelectorAll:()=>[],getElementById:element,addEventListener:(n,f)=>add(documentListeners,n,f)};
  document.documentElement.dataset.landing=landing;
  const window={parent,addEventListener:(n,f)=>add(listeners,n,f),scrollTo(){},scrollY:0};
  const context=vm.createContext({atob,markdownit:()=>({renderer:{rules:{}},render:()=>''}),structuredClone,console,Date,Map,Set,URL,parent,window,document,innerWidth:1200,crypto:{randomUUID:()=>String(++serial)},MutationObserver:class{observe(){}disconnect(){}},ResizeObserver:class{observe(){}disconnect(){}},matchMedia:()=>({matches:false,addEventListener(){},removeEventListener(){}}),setTimeout:(fn,ms)=>{const id=++serial;timers.set(id,{fn,ms});return id;},clearTimeout:id=>timers.delete(id),setInterval:(fn,ms)=>{const id=++serial;timers.set(id,{fn,ms,interval:true});return id;},clearInterval:id=>timers.delete(id)});
  let source=readFileSync(new URL(kind==='project'?'../src/project-page.html':'../src/workflow-ui.js',import.meta.url),'utf8');
  if(kind==='project')source=source.match(/<script>([\s\S]*?)<\/script>/)[1];
  vm.runInContext(source,context);
  if(kind==='project')vm.runInContext('patchHtml = (root, html) => { root.innerHTML = html; };',context);
  const emit=(name,event)=>{for(const fn of listeners.get(name)||[])fn(event);};
  return {requests,timers,context,document,elements,
    active(active,generation=1,source=parent){emit('message',{source,data:{channel:'dsh-project-runtime',method:'active',input:{active,generation}}});},
    graphToggle(){for(const fn of documentListeners.get('toggle')||[])fn({target:{open:true,matches:()=>true,dataset:{detailState:'["project-graph"]'}}});},
    visibility(state){document.visibilityState=state;for(const fn of documentListeners.get('visibilitychange')||[])fn();},
    dispose(){emit('pagehide',{});},resume(){emit('pageshow',{persisted:true});},
    poll:()=>vm.runInContext('poll()',context),
    action:(action,id)=>vm.runInContext(`actions(${JSON.stringify(action)},${JSON.stringify(id)})`,context),
    async answer(request,value){answered.add(request.id);emit('message',{source:parent,data:{channel:'dsh-project-runtime',id:request.id,value}});await new Promise(resolve=>setImmediate(resolve));},
    reads(){return requests.filter(row=>row.id);},
    async drain(handler){for(let i=0;i<50;i++){const pending=requests.filter(row=>row.id&&!answered.has(row.id));if(!pending.length)return;for(const request of pending)await this.answer(request,await handler(request));}throw Error('UI read did not settle');},
    async tick(ms){const rows=[...timers].filter(([,timer])=>timer.ms===ms);for(const [id,timer] of rows){if(!timer.interval)timers.delete(id);await timer.fn();}},
  };
}
const snapshot={settings:{root:null,revision:0},nodes:[],viewContext:{role:'planner',scope:'all',nodeId:'local'},viewCapabilities:{planner:true,executor:true}};
function board(request,items=[],total=items.length){return {columns:Object.fromEntries(request.input.columns.map(({status,page})=>[status,{items:items.filter(task=>task.status===status),page,pageSize:5,total:status==='error'?total:0,pages:status==='error'?Math.ceil(total/5):0}])),counts:{baseTotal:total,byStatus:{error:total},byResponsibility:{none:total},unreadCompleted:0,matchedTotal:total,matchedByStatus:{error:total}},revision:'r1',sampledAt:'2026-11-01T00:00:00Z',viewContext:snapshot.viewContext,nodes:[]};}
async function complete(p,rows=p.reads().slice(-2),items=[],total=items.length){for(const request of rows)await p.answer(request,request.method==='readBootstrap'?snapshot:board(request,items,total));}

test('sidebar resolves project access before reading the first list and honors cancellation', async()=>{
  for(const personalAvailable of [true,false]){
    const p=fixture('project','projects');
    p.active(true);
    assert.deepEqual(p.reads().map(r=>r.method),['readBootstrap']);
    await p.answer(p.reads()[0],{...snapshot,personalAvailable});
    assert.deepEqual(p.reads().map(r=>r.method),['readBootstrap',personalAvailable?'personalOverview':'projectListPage']);
    await p.answer(p.reads()[1],{items:[],total:0,page:0,pages:0,...(personalAvailable?{days:7}:{})});
    assert.match(p.elements.get('app').innerHTML,/data-action="projects" aria-current="page"/);
    assert.equal(p.elements.get('app').innerHTML.includes('class="ov-table"'),personalAvailable);
    p.dispose();
  }
  const p=fixture('project','projects');
  p.active(true);
  p.active(false,2);
  await p.answer(p.reads()[0],{...snapshot,personalAvailable:true});
  assert.equal(p.reads().length,1);
  p.dispose();
});

async function overviewFixture(rows){
  const p=fixture('project','projects');
  p.active(true);
  await p.answer(p.reads()[0],{...snapshot,personalAvailable:true});
  await p.answer(p.reads()[1],{items:rows,total:rows.length,page:0,pages:1,days:7});
  return p;
}
const businessGroup={id:'scan',title:'扫码计件',total:1,done:0};
const payroll={id:'pay',title:'工资核算',total:1,done:0,active:0};
const preview={branches:[businessGroup],milestones:[],tasks:[{title:'确认扫码',id:'one',personal:true,branches:['scan'],milestones:[]}]};

test('return restores the correct project list after schedules, the full panel and the scope picker',async()=>{
  const p=await overviewFixture([{...payroll,preview}]);
  const html=()=>p.elements.get('app').innerHTML;
  const navigate=async(action,id)=>{
    const pending=p.action(action,id);
    await p.drain(request=>{
      switch(request.method){
        case 'readBootstrap':return {...snapshot,personalAvailable:true};
        case 'personalOverview':return {items:[{...payroll,preview}],total:1,page:0,pages:1,days:7};
        case 'projectListPage':return {items:[{id:'pay',title:'工资核算',goal:'项目范围'}],total:1,page:0,pages:1};
        case 'scheduleListPage':return {items:[],total:0,page:0,pages:0};
        default:throw Error(request.method);
      }
    });
    await pending;
    assert.doesNotMatch(html(),/project-grid|class="project-card/);
  };
  await p.action('overview-expand','pay');
  await navigate('schedules');
  await navigate('nav-back','projects');
  assert.match(html(),/class="ov-table"/);
  assert.match(html(),/扫码计件/);
  await navigate('fullpanel');
  await navigate('panel-tab','projects');
  assert.match(html(),/class="ov-table"/);
  await navigate('pick-project');
  assert.match(html(),/data-action="scope-select"/);
  await navigate('scope-cancel');
  assert.match(html(),/class="ov-table"/);
  await navigate('nav-back','return');
  assert.match(html(),/data-action="projects" aria-current="page"/);
  assert.match(html(),/扫码计件/);
  p.dispose();
});

test('overview opens small and empty projects, groups and repeated clicks without waiting for any RPC',async()=>{
  const p=await overviewFixture([{...payroll,preview},{...payroll,id:'empty',title:'空项目',total:0}]);
  const html=()=>p.elements.get('app').innerHTML;
  const flip=id=>p.action('overview-expand',id);
  const first=flip('pay');
  assert.equal(p.reads().length,2);
  await first;
  assert.match(html(),/class="ov-row ov-group"/);
  await p.action('overview-group',JSON.stringify(['pay','branches','scan']));
  assert.match(html(),/确认扫码/);
  await flip('pay');assert.doesNotMatch(html(),/确认扫码/);
  await flip('pay');assert.match(html(),/确认扫码/);
  await flip('empty');assert.match(html(),/class="ov-empty">暂无活跃任务/);
  await flip('empty');assert.equal(p.reads().length,2);
  p.dispose();
});
test('overview reads only a missing project, drops late pages after collapse and never relabels loading as empty',async()=>{
  const p=await overviewFixture([{...payroll,preview},{...payroll,id:'more',title:'更多项目',total:41}]);
  const html=()=>p.elements.get('app').innerHTML;
  await p.action('overview-expand','pay');
  const open=p.action('overview-expand','more');
  assert.deepEqual(p.reads().slice(2).map(r=>[r.method,r.input.project,r.input.page]),[['personalOverview','more',0]]);
  assert.match(html(),/正在加载/);assert.doesNotMatch(html(),/暂无活跃任务/);
  await p.action('overview-expand','more');assert.doesNotMatch(html(),/正在加载/);
  await p.answer(p.reads()[2],{...preview,summary:{...payroll,id:'more'},pages:3});
  await open;
  assert.equal(p.reads().length,3);
  assert.equal((html().match(/class="ov-row ov-group"/g)||[]).length,1);
  p.dispose();
});

test('overview opens large groups on demand, shares slow requests and caches only matching pages',async()=>{
  const group={...businessGroup,total:21},summary={...payroll,total:21};
  const headers={branches:[group],milestones:[]};
  const item=(version)=>({...summary,detailVersion:version,preview:headers});
  const page=(version,start,count)=>({
    ...(start===0?headers:{branches:[],milestones:[]}),summary,detailVersion:version,pages:2,
    tasks:Array.from({length:count},(_,n)=>({...preview.tasks[0],id:String(start+n),title:version+'任务'+(start+n)}))
  });
  const p=await overviewFixture([item('A')]),html=()=>p.elements.get('app').innerHTML;
  const toggle=()=>p.action('overview-group',JSON.stringify(['pay','branches','scan']));
  const poll=async version=>{
    const before=p.reads().length,refresh=p.poll();
    for(const request of p.reads().slice(before)){
      await p.answer(request,request.method==='readBootstrap'?{...snapshot,personalAvailable:true}:{days:7,items:[item(version)],total:1,pages:1,page:0});
    }
    await refresh;
  };
  await p.action('overview-expand','pay');
  assert.match(html(),/扫码计件/);assert.equal(p.reads().length,2);
  await toggle();await toggle();await toggle();
  assert.match(html(),/正在加载/);assert.equal(p.reads().length,3);
  await p.answer(p.reads()[2],page('A',0,20));
  assert.equal(p.reads()[3].input.page,1);
  assert.match(html(),/A任务19/);assert.match(html(),/正在加载/);
  await p.answer(p.reads()[3],page('A',20,1));
  assert.match(html(),/A任务20/);assert.doesNotMatch(html(),/正在加载/);
  await poll('A');await toggle();await toggle();
  assert.equal(p.reads().length,6,'an unchanged poll or a repeated click does not redownload pages');
  await poll('B');
  assert.doesNotMatch(html(),/A任务/);assert.match(html(),/正在加载/);
  const old=p.reads().at(-1);assert.equal(old.input.page,0);
  await poll('C');
  const fresh=p.reads().at(-1);assert.notEqual(fresh.id,old.id);
  await p.answer(old,page('B',0,20));
  assert.equal(p.reads().at(-1),fresh,'stale requests cannot continue to page two');
  await p.answer(fresh,page('C',0,20));
  await p.answer(p.reads().at(-1),page('D',20,1));
  assert.match(html(),/明细加载失败/);assert.doesNotMatch(html(),/[BCD]任务/);
  await p.action('overview-retry','pay');
  await p.answer(p.reads().at(-1),page('D',0,20));
  await p.answer(p.reads().at(-1),page('D',20,1));
  assert.match(html(),/D任务20/);assert.doesNotMatch(html(),/明细加载失败/);
  p.dispose();
});

test('an empty active milestone is visible and hiding the panel cancels remaining detail pages',async()=>{
  const p=await overviewFixture([{...payroll,total:0,active:1,preview:{branches:[],milestones:[{id:'m',title:'验收里程碑',total:0,done:0}],tasks:[]}},{...payroll,id:'large',total:41}]);
  await p.action('overview-expand','pay');
  await p.action('overview-group',JSON.stringify(['pay','milestones','m']));
  assert.match(p.elements.get('app').innerHTML,/验收里程碑/);
  assert.equal(p.reads().length,2);
  await p.action('overview-expand','large');
  p.active(false,2);
  await p.answer(p.reads()[2],{...preview,pages:3});
  assert.equal(p.reads().length,3);
  p.dispose();
});

test('task iframe is inactive until a source-validated handshake, and CSS-hidden host stops reads',async()=>{
  const p=fixture();assert.equal(p.reads().length,0);
  assert.ok(p.requests.some(row=>row.method==='ready'));
  p.active(true,1,{});assert.equal(p.reads().length,0);
  p.active(true,1);assert.equal(p.reads().length,2);
  await complete(p);
  assert.ok([...p.timers.values()].some(row=>row.ms===3000));
  p.active(false,2);assert.equal([...p.timers.values()].filter(row=>row.ms===3000||row.ms===1000).length,0);
  await p.tick(3000);assert.equal(p.reads().length,2);
  p.active(true,1);assert.equal(p.reads().length,2);
  p.active(true,3);assert.equal(p.reads().length,4);
  p.dispose();assert.equal([...p.timers.values()].filter(row=>row.ms===3000||row.ms===1000).length,0);
});
test('task tab hide discards in-flight data and resumes immediately without an overlapping timer',async()=>{
  const p=fixture();p.active(true,1);const stale=p.reads();
  p.visibility('hidden');
  await complete(p,stale,[{id:'stale',title:'stale',status:'error'}]);
  assert.equal(vm.runInContext('state.tasks.length',p.context),0);
  p.visibility('visible');assert.equal(p.reads().length,4);
  await complete(p);
  assert.equal([...p.timers.values()].filter(row=>row.ms===3000).length,1);
  p.dispose();
});
test('workflow injected client waits for activation and ignores a response delivered after hiding',async()=>{
  const p=fixture('workflow');assert.equal(p.reads().length,0);
  p.active(true,1);const request=p.reads()[0];assert.equal(request.method,'workflowListPage');
  p.active(false,2);await p.answer(request,{items:[],page:0,pageSize:20,total:0,pages:0});
  assert.equal(p.elements.get('connection')?.textContent || '','');
  assert.equal([...p.timers.values()].filter(row=>row.ms===10000).length,0);
  p.active(true,3);assert.equal(p.reads().length,2);p.dispose();
});
test('host visibility follows CSS visibility and unmount even while the browser tab is visible',()=>{
  let ui,mutation,intersection,resize;
  const events=new Map(),element={isConnected:true,getClientRects:()=>[{}]};
  let rects=[{}],visibility='visible';element.getClientRects=()=>rects;
  vm.runInNewContext(readFileSync(new URL('../src/settings-client.js',import.meta.url),'utf8'),{
    structuredClone,document:{visibilityState:'visible',documentElement:{},addEventListener:(n,f)=>events.set(n,f),removeEventListener:n=>events.delete(n)},
    getComputedStyle:()=>({visibility}),MutationObserver:class{constructor(fn){mutation=fn;}observe(){}disconnect(){}},IntersectionObserver:class{constructor(fn){intersection=fn;}observe(){}disconnect(){}},ResizeObserver:class{constructor(fn){resize=fn;}observe(){}disconnect(){}},
    window:{__ModuleLoader__:{load(row){ui=row.factory(()=>({}));}}},
  });
  const values=[],stop=ui.watchTaskPanelVisibility(element,value=>values.push(value));
  assert.deepEqual(values,[true]);rects=[];mutation();assert.deepEqual(values,[true,false]);
  rects=[{}];intersection();assert.deepEqual(values,[true,false,true]);
  visibility='hidden';resize();assert.equal(values.at(-1),false);
  visibility='visible';mutation();element.isConnected=false;mutation();assert.equal(values.at(-1),false);
  stop();assert.equal(events.has('visibilitychange'),false);
});

test('board page is requested on the backend and global counts do not shrink to five cards',async()=>{
  const p=fixture();p.active(true,1);
  const items=Array.from({length:5},(_,i)=>({id:'first-'+i,title:'First '+i,status:'error',project:'unassigned',checkin:{responsibility:{state:'none'}}}));
  await complete(p,undefined,items,50);
  assert.match(p.elements.get('app').innerHTML,/当前组合 50 项/);
  const next=p.action('board-page',JSON.stringify({status:'error',delta:1}));
  const calls=p.reads().slice(-2),query=calls.find(row=>row.method==='taskBoard');
  assert.equal(query.input.columns.find(row=>row.status==='error').page,1);
  const second=items.map((row,i)=>({...row,id:'second-'+i,title:'Second '+i}));await complete(p,calls,second,50);await next;
  assert.match(p.elements.get('app').innerHTML,/Second 0/);assert.doesNotMatch(p.elements.get('app').innerHTML,/First 0/);
  assert.equal(p.reads().some(row=>row.method==='projectSnapshot'),false);p.dispose();
});
test('task detail outside the page and report body are read only after opening that identity',async()=>{
  const p=fixture();p.active(true,1);await complete(p);
  assert.equal(p.reads().some(row=>row.method==='taskDetail'),false);
  const opened=p.action('task','outside');const request=p.reads().at(-1);assert.equal(request.method,'taskDetail');assert.equal(request.input.taskId,'outside');
  const empty={items:[],page:0,pageSize:5,total:0,pages:0};
  await p.answer(request,{task:{id:'outside',title:'Outside page',project:'unassigned',status:'done',reportId:'report',runId:'run'},runs:empty,reports:empty,childAttention:empty});
  const run=p.reads().at(-1);assert.equal(run.method,'taskRunDetail');await p.answer(run,{run:{id:'run',taskId:'outside',state:'succeeded'},attempts:[],reports:empty,children:empty});
  const report=p.reads().at(-1);assert.equal(report.method,'taskReportDetail');assert.equal(report.input.reportId,'report');
  await p.answer(report,{id:'report',taskId:'outside',runId:'run',body:'Exact requested body',contentVersion:'content',kind:'result'});await opened;
  assert.match(p.elements.get('overlays').innerHTML,/Outside page/);p.dispose();
});

test('unchanged visible polls reuse selected report bodies and run inputs, while content-version changes fetch anew',async()=>{
  const p=fixture(),empty={items:[],total:0,pages:0,page:0,pageSize:5};let version='one';
  const task={id:'selected',title:'Selected',project:'unassigned',status:'error',runId:'run',reportId:'report',actionVersion:'action-one'};
  const serve=request=>{const report={id:'report',taskId:task.id,runId:'run',kind:'result',title:'Result',contentVersion:version};switch(request.method){
    case 'readBootstrap':return snapshot;
    case 'taskBoard':return board(request,[task],1);
    case 'taskDetail':return {task,runs:{...empty,items:[{id:'run',taskId:task.id,state:'succeeded'}],total:1,pages:1},reports:{...empty,items:[report],total:1,pages:1},childAttention:empty};
    case 'taskRunDetail':return {run:{id:'run',taskId:task.id,state:'succeeded',inputSnapshot:{description:'large immutable input'}},attempts:[],reports:{...empty,items:[report],total:1,pages:1},children:empty};
    case 'taskReportDetail':return {...report,body:'Body '+version};
    default:throw Error('Unexpected read '+request.method);
  }};
  p.active(true,1);await p.drain(serve);let pending=p.action('task',task.id);await p.drain(serve);await pending;
  assert.equal(p.reads().filter(row=>row.method==='taskReportDetail').length,1);assert.equal(p.reads().filter(row=>row.method==='taskRunDetail').length,1);
  pending=p.poll();for(const request of p.reads().slice(-2))await p.answer(request,serve(request));
  assert.match(p.elements.get('overlays').innerHTML,/overlay task-detail/,'an in-flight poll keeps the cached detail drawer mounted');
  assert.doesNotMatch(p.elements.get('overlays').innerHTML,/正在读取所选任务/);await p.drain(serve);await pending;
  assert.equal(p.reads().filter(row=>row.method==='taskReportDetail').length,1);assert.equal(p.reads().filter(row=>row.method==='taskRunDetail').length,1);
  version='two';pending=p.poll();await p.drain(serve);await pending;
  assert.equal(p.reads().filter(row=>row.method==='taskReportDetail').length,2);assert.equal(vm.runInContext('reportBodies.size',p.context),1);
  assert.equal(vm.runInContext("state.records.reports.find(report=>report.id==='report').body",p.context),'Body two');p.dispose();
});
test('a cached browser page resumes through a fresh host handshake',async()=>{
  for(const kind of ['project','workflow']){
    const p=fixture(kind);p.active(true,1);p.dispose();const before=p.reads().length;
    p.resume();assert.equal(p.reads().length,before);assert.equal(p.requests.at(-1).method,'ready');
    p.active(true,2);assert.ok(p.reads().length>before);p.dispose();
  }
});
test('workflow drag defers a tick without permanently stopping the next refresh',async()=>{
  const p=fixture('workflow');p.active(true,1);await p.answer(p.reads()[0],{items:[],page:0,pageSize:20,total:0,pages:0});
  const graph=p.elements.get('graph-container');graph.handlers.get('pointerdown')({button:0,pointerId:1,clientX:0,clientY:0,target:{closest:()=>null},preventDefault(){}});
  await p.tick(10000);assert.equal(p.reads().length,1);assert.equal([...p.timers.values()].filter(row=>row.ms===10000).length,1);
  graph.handlers.get('pointercancel')();const tick=p.tick(10000);assert.equal(p.reads().length,2);await p.answer(p.reads()[1],{items:[],page:0,pageSize:20,total:0,pages:0});await tick;p.dispose();
});

test('real authority products drive all project graph pages and preserve the selected report version',async t=>{
  const {demandProductFixture}=await import('./fixtures/demand-products.mjs');
  const {Workbench}=await import('../dist/workbench.js');
  const f=demandProductFixture(t),workbench=new Workbench(f.ledger);
  const {WorkflowRuntime}=await import('../dist/workflows.js'),{ProgramRegistry}=await import('../dist/workflow-programs.js');new WorkflowRuntime(f.ledger,new ProgramRegistry('central'));
  workbench.manage('make-project','create_project',{projectId:'ui-project',title:'UI project',goal:'Keep every branch reachable',state:'active'});
  workbench.manage('make-backlog','create_backlog',{backlogId:'ui-backlog',projectId:'ui-project',title:'Tasks',goal:'Keep every branch reachable',state:'open',priority:'normal'});
  const root=f.task('ui-root',{policy:{maxChildren:100,maxDescendants:100}});workbench.manage('link-root','link_backlog_task',{backlogId:'ui-backlog',taskId:root.taskId});
  const children=Array.from({length:60},(_,i)=>f.task('ui-child-'+i,{parentTaskId:root.taskId}));
  const selected=children.at(-1),run=f.run(selected,'ui-run'),report=f.report(selected,run,'ui-report','result',{body:'Initial body '+'.'.repeat(256*1024)});
  const p=fixture(),serve=request=>f.read(request.method,request.input);
  p.active(true,1);await p.drain(serve);
  let pending=p.action('project','ui-project');await p.drain(serve);await pending;
  assert.equal(p.reads().some(row=>row.method==='taskGraphPage'),false,'the closed relationship disclosure does not read the graph');
  pending=p.action('graph-more','ui-project');await p.drain(serve);await pending;
  assert.equal(vm.runInContext("graphResults.get('ui-project').items.length",p.context),50);
  assert.equal(vm.runInContext("graphResults.get('ui-project').total",p.context),61);
  assert.ok(vm.runInContext("graphResults.get('ui-project').items.some(task=>task.parentTaskId)",p.context),'the authority returns child topology, not root-only pages');
  pending=p.action('graph-more','ui-project');await p.drain(serve);await pending;
  assert.equal(vm.runInContext("graphResults.get('ui-project').items.length",p.context),61);
  assert.ok(vm.runInContext("graphResults.get('ui-project').items.map(task=>task.id)",p.context).includes(selected.taskId)); 
  const graphReads=p.reads().filter(row=>row.method==='taskGraphPage').length;
  for(let i=0;i<5;i++)p.graphToggle();
  assert.equal(p.reads().filter(row=>row.method==='taskGraphPage').length,graphReads,'render-generated disclosure events do not read the cached graph again');
  vm.runInContext("disclosureStates.set(disclosureKey('project-graph','ui-project'),true)",p.context);
  pending=p.poll();await p.drain(serve);await pending;
  assert.equal(vm.runInContext("graphResults.get('ui-project').items.length",p.context),61,'visible polling preserves the loaded second topology page');

  pending=p.action('task',selected.taskId);await p.drain(serve);await pending;
  const before=p.reads().filter(row=>row.method==='taskReportDetail').length;
  pending=p.poll();await p.drain(serve);await pending;
  assert.equal(p.reads().filter(row=>row.method==='taskReportDetail').length,before,'unchanged visible polling does not redownload a 256 KiB report');
  f.db.prepare("UPDATE entities SET data=json_set(data,'$.body',?) WHERE kind='report' AND id=?").run('Revised exact body',report.reportId);
  pending=p.poll();await p.drain(serve);await pending;
  assert.equal(p.reads().filter(row=>row.method==='taskReportDetail').length,before+1);
  assert.equal(vm.runInContext("state.records.reports.find(report=>report.id==='ui-report').body",p.context),'Revised exact body');
  assert.equal(p.reads().some(row=>row.method==='projectSnapshot'||row.method==='workflowView'),false);p.dispose();
});

test('hiding an in-flight HTML preview releases loading so the restored panel can retry the same version',async()=>{
 const p=fixture(),empty={items:[],total:0,pages:0,page:0,pageSize:5},task={id:'html-task',title:'HTML',project:'unassigned',status:'error',runId:'html-run',reportId:'html-report',actionVersion:'v1'},report={id:'html-report',taskId:'html-task',runId:'html-run',title:'HTML',kind:'result',contentVersion:'same-version',hasHtmlPresentation:true};
 const serve=request=>{switch(request.method){case 'readBootstrap':return snapshot;case 'taskBoard':return board(request,[task],1);case 'taskDetail':return {task,runs:{...empty,items:[{id:'html-run',taskId:task.id}],total:1,pages:1},reports:{...empty,items:[report],total:1,pages:1},childAttention:empty};case 'taskRunDetail':return {run:{id:'html-run',taskId:task.id,state:'succeeded'},attempts:[],reports:{...empty,items:[report],total:1,pages:1},children:empty};case 'taskReportDetail':return {...report,body:'Alternative text'};default:throw Error('Unexpected read '+request.method);}};
 p.active(true,1);await p.drain(serve);let pending=p.action('task',task.id);await p.drain(serve);await pending;
 pending=p.action('report-preview',report.id);const old=p.reads().at(-1);assert.equal(old.method,'getProjectReportPresentation');p.active(false,2);
 const value={reportId:report.id,taskId:task.id,runId:'html-run',contentVersion:report.contentVersion,presentation:{mediaType:'text/html',body:'<p>Exact HTML</p>'}};
 await p.answer(old,value);await pending;p.active(true,3);await p.drain(serve);
 assert.doesNotMatch(p.elements.get('overlays').innerHTML,/正在加载报告…/);
 pending=p.action('report-preview',report.id);const retry=p.reads().at(-1);assert.equal(retry.method,'getProjectReportPresentation');assert.notEqual(retry.id,old.id);await p.answer(retry,value);await pending;
 assert.match(p.elements.get('overlays').innerHTML,/Exact HTML/);p.dispose();
});

test('a session query changed during a poll schedules the new query and ignores stale completion',async()=>{
 let ui;vm.runInNewContext(readFileSync(new URL('../src/settings-client.js',import.meta.url),'utf8'),{structuredClone,window:{__ModuleLoader__:{load(row){ui=row.factory(()=>({}));}}}});
 const requests=[],scheduled=[],monitor=new ui.SessionTaskMonitor((method,input)=>new Promise(resolve=>requests.push({method,input,resolve})),'s');monitor.active=true;monitor.onSettled=delay=>scheduled.push(delay);
 const first=monitor.load();monitor.setQuery({status:'error',search:'executor-session',page:1});assert.equal(requests.length,2);assert.equal(requests[1].method,'sessionTaskPage');assert.equal(requests[1].input.status,'error');assert.equal(requests[1].input.search,'executor-session');assert.equal(requests[1].input.page,1);
 requests[1].resolve({sessionId:'s',items:[],counts:{all:9,error:2},page:0,pages:0,total:0});await new Promise(resolve=>setImmediate(resolve));assert.deepEqual(scheduled,[5000]);
 requests[0].resolve({sessionId:'s',items:[{id:'stale'}],counts:{all:1}});await first;
 assert.equal(monitor.state.value.counts.all,9);assert.equal(monitor.state.value.tasks.length,0);assert.deepEqual(scheduled,[5000]);monitor.dispose();
});

test('session details stop follow-up reads when hidden between owner detail and run metadata',async()=>{
 let ui;vm.runInNewContext(readFileSync(new URL('../src/settings-client.js',import.meta.url),'utf8'),{structuredClone,window:{__ModuleLoader__:{load(row){ui=row.factory(()=>({}));}}}});
 const requests=[],monitor=new ui.SessionTaskMonitor((method,input)=>new Promise(resolve=>requests.push({method,input,resolve})),'s');monitor.active=true;monitor.state.value={tasks:[{id:'task',owner:'task',direct:true,detailVersion:'one'}]};
 monitor.toggleTask('task',true);assert.equal(requests[0].method,'sessionTaskDetail');monitor.active=false;monitor.suspend();requests[0].resolve({task:{id:'task'},runs:{items:[]}});await new Promise(resolve=>setImmediate(resolve));
 assert.equal(requests.length,1,'hidden panels must not start the follow-up executionPage read');monitor.dispose();
});

test('executor claims use the bounded product envelope and later pages remain reachable',async()=>{
 const p=fixture();vm.runInContext("state.taskView='executor'",p.context);
 const context={...snapshot.viewContext,role:'executor',scope:'local'};
 const claims=page=>({items:[{runId:'claim-'+page,state:'pending'}],page,pageSize:20,total:21,pages:2,revision:'claims',sampledAt:'2026-11-01T00:00:00Z'});
 const respond=request=>request.method==='readBootstrap'?{...snapshot,viewContext:context,executorClaims:claims(0)}:request.method==='executorClaimsPage'?claims(request.input.page):{...board(request),viewContext:context};
 p.active(true);await p.drain(respond);
 assert.match(p.elements.get('app').innerHTML,/claim-0/);assert.match(p.elements.get('app').innerHTML,/executor-claims-page/);
 const next=p.action('executor-claims-page',JSON.stringify({delta:1}));await p.drain(respond);await next;
 assert.match(p.elements.get('app').innerHTML,/claim-1/);assert.doesNotMatch(p.elements.get('app').innerHTML,/claim-0/);
 assert.equal(p.reads().find(request=>request.method==='executorClaimsPage').input.page,1);p.dispose();
});

test('executor task details retain local reminder controls and history filters before paging',async()=>{
 const p=fixture();vm.runInContext("state.taskView='executor'",p.context);
 const card={id:'alert-task',title:'Local exception',status:'error',project:'unassigned',alert:{recordId:'record',fingerprint:'f',canAcknowledge:true,acknowledged:false}},empty={items:[],total:0,pages:0,page:0,pageSize:5},context={...snapshot.viewContext,role:'executor',scope:'local'};
 const serve=request=>request.method==='readBootstrap'?{...snapshot,viewContext:context}:request.method==='taskDetail'?{task:card,runs:empty,reports:empty,childAttention:empty}:{...board(request,[card],1),viewContext:context};
 p.active(true);await p.drain(serve);assert.equal(p.reads().find(row=>row.method==='taskBoard').input.excludeHandled,true);
 let pending=p.action('task',card.id);await p.drain(serve);await pending;assert.match(p.elements.get('overlays').innerHTML,/确认本机提醒/);
 card.alert={...card.alert,acknowledged:true,acknowledgedAt:'2026-11-01T00:00:00Z'};pending=p.poll();await p.drain(serve);await pending;assert.match(p.elements.get('overlays').innerHTML,/撤销本机确认/);
 pending=p.action('executor-alert-history');await p.drain(serve);await pending;
 const query=p.reads().filter(row=>row.method==='taskBoard').at(-1).input;assert.equal(query.excludeHandled,false);assert.ok(query.columns.some(column=>column.status==='handled'));p.dispose();
});

test('late single-session task details cannot navigate after the user selects another task or closes the detail',async()=>{
 for(const next of ['task','close']){
  const p=fixture(),empty={items:[],total:0,pages:0,page:0,pageSize:20},a={id:'timeline-a',title:'Task A',project:'unassigned',status:'draft'},b={id:'timeline-b',title:'Task B',project:'unassigned',status:'draft'},sessions={...empty,items:[{nodeId:'local',sessionId:'session-a',native:true,source:false,runCount:1}],total:1,pages:1};
  p.active(true,1);await complete(p,undefined,[a,b]);
  vm.runInContext(`taskDetailResults.set('timeline-a',${JSON.stringify({task:a,sessions,runs:empty,reports:empty,childAttention:empty})});`,p.context);
  const original=p.action('task-timeline',a.id),requestA=p.reads().at(-1);assert.equal(requestA.method,'taskDetail');
  const changed=p.action(next,b.id);
  if(next==='task'){const requestB=p.reads().at(-1);await p.answer(requestB,{task:b,sessions:empty,runs:empty,reports:empty,childAttention:empty});}await changed;
  await p.answer(requestA,{task:a,sessions,runs:empty,reports:empty,childAttention:empty});await original;
  assert.equal(p.reads().some(row=>row.method==='projectOpenTaskTimeline'),false);
  assert.equal(vm.runInContext('state.overlay?.id',p.context),next==='task'?b.id:undefined);p.dispose();
 }
});
