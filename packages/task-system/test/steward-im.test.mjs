import test from 'node:test';
import assert from 'node:assert/strict';
import {routeStewardIm} from '../dist/steward-im.js';
const binding={sourceId:'feishu-owner',userId:'owner',chatId:'private-owner'};
function fixture(patch={}){const replies=[];return {replies,event:{message:{key:'bot|message-1',text:'continue',sender:{id:'owner',self:false},chat:{source:'feishu-owner',ref:{id:'private-owner',type:'direct'}},...patch},source:{writable:true},reply:async(text,options)=>replies.push({text,...options})}};}
test('bound owner private text reaches central main with deterministic command id and duplicate-safe replies',async()=>{
 const f=fixture(),calls=[];const port={call:async(method,args)=>{calls.push({method,args});return {commandMessage:{id:'central-user',state:{kind:'completed'}},messages:[{id:'answer',role:'assistant',replyTo:'central-user',text:'same central answer'}]};}};
 const next=()=>assert.fail('bound private chat must not reach default dispatcher');
 await routeStewardIm(f.event,next,[binding],port);await routeStewardIm(f.event,next,[binding],port);
 assert.equal(calls[0].args[0].conversationId,'main');assert.equal(calls[0].args[0].commandId,calls[1].args[0].commandId);assert.equal(calls[0].args[0].originNodeId,undefined);
 assert.equal(f.replies[0].text,'same central answer');assert.equal(f.replies[0].operationId,f.replies[1].operationId);
});
test('unbound users, groups, other sources and read-only sources preserve existing routing',async()=>{
 for(const change of [f=>f.event.message.sender.id='stranger',f=>f.event.message.chat.ref.type='group',f=>f.event.message.chat.source='qq',f=>f.event.source.writable=false,f=>f.event.message.chat.ref.id='other']){const f=fixture();change(f);let passed=false;await routeStewardIm(f.event,async()=>{passed=true;},[binding],{call:()=>assert.fail()});assert.equal(passed,true);assert.equal(f.replies.length,0);}
});
test('bound slash commands cannot reset an unrelated native session; history reads same main',async()=>{
 const f=fixture({command:{name:'clear'}});let called=false;await routeStewardIm(f.event,()=>assert.fail(),[binding],{call:()=>{called=true;}});assert.equal(called,false);assert.match(f.replies[0].text,/不执行本机/);
 f.event.message.command={name:'history'};await routeStewardIm(f.event,()=>assert.fail(),[binding],{call:async(method,args)=>{assert.equal(method,'reconcile');assert.equal(args[0].conversationId,'main');return {messages:[{role:'assistant',text:'Web entered text'}]};}});assert.match(f.replies[1].text,/Web entered text/);
});
test('central failure is explicit and never falls into a local dispatcher',async()=>{
 const f=fixture();await routeStewardIm(f.event,()=>assert.fail(),[binding],{call:async()=>{throw Error('disconnected');}});assert.match(f.replies[0].text,/中央管家暂时不可用/);
});

test('official Cordis waterfall consumes bound commands before older command listeners and default dispatcher',async()=>{
 const {Context}=await import('@deepseek-ai/cordis');
 const {mountStewardIm}=await import('../dist/steward-im.js');
 const ctx=new Context();let oldCommands=0,dispatched=0;
 ctx.on('im/message',async(_event,next)=>{oldCommands++;return next();},{prepend:true});
 const service={config:{centralMode:'remote',stewardImBindings:[binding]}};
 // The bound /clear path must not need or call a central service.
 const provided=await ctx.plugin({name:'steward-im-fixture-service',apply(scope){scope.reflect.provide('taskSystem',service);}});await provided.await();
 mountStewardIm(ctx,service);
 try {
  const f=fixture({command:{name:'clear'}});
  const value=await ctx.waterfall('im/message',f.event,async()=>{dispatched++;return {kind:'ignored'};});
  assert.equal(value.by,'central-steward');assert.equal(oldCommands,0);assert.equal(dispatched,0);
  f.event.message.sender.id='other';await ctx.waterfall('im/message',f.event,async()=>{dispatched++;return {kind:'ignored'};});
  assert.equal(oldCommands,1);assert.equal(dispatched,1);
 }finally{await ctx.fiber.dispose();}
});


test('central routing clarification is delivered as the actual question without an offline claim',async()=>{
 const f=fixture();await routeStewardIm(f.event,()=>assert.fail(),[binding],{call:async(_method,args)=>({messages:[],commandMessage:null,router:[{commandId:args[0].commandId,phase:'clarifying',questionId:'question',text:'原请求',options:[],question:'这条消息是否继续昨天的话题？'}]})});
 assert.match(f.replies[0].text,/这条消息是否继续昨天的话题？/);
});

const question=(id='pending-1',options=[{label:'新开普通话题',target:{kind:'workbench'},action:'create-topic'}])=>({commandId:id,questionId:'question-'+id,phase:'clarifying',parent:null,text:'需要保留的原始长请求',question:'要新开普通话题吗？',options,original:{conversationId:'main',commandId:id,text:'需要保留的原始长请求',routingMode:'auto'}});
const answer=()=>({commandMessage:{id:'original-user',commandId:'pending-1',state:{kind:'completed'}},messages:[{id:'central-answer',role:'assistant',replyTo:'original-user',text:'中央原请求已继续'}],router:[]});

test('private text can select the same offered new-topic action without model routing',async()=>{
 const {stewardImQuestionId}=await import('../dist/steward-im.js');const q=question(),id=stewardImQuestionId(q),calls=[];
 const f=fixture({text:`/new ${id}`});
 await routeStewardIm(f.event,()=>assert.fail(),[binding],{call:async(method,args)=>{calls.push({method,args});return method==='reconcile'?{messages:[],commandMessage:null,router:[q]}:answer();}});
 const sent=calls.find(row=>row.method==='send').args[0];assert.equal(sent.routeQuestionId,q.questionId);assert.equal(sent.routeCreateTopic,true);assert.deepEqual(sent.target,{kind:'workbench'});assert.equal(sent.routingMode,undefined);assert.equal(f.replies[0].text,'中央原请求已继续');
});

test('multiple pending questions require a stable explicit reference and history lists their actual options',async()=>{
 const a=question('a'),b=question('b'),f=fixture({text:'新开普通话题'});let sends=0;
 const port={call:async(method)=>{if(method==='send')sends++;return {messages:[],commandMessage:null,router:[a,b]};}};
 await routeStewardIm(f.event,()=>assert.fail(),[binding],port);assert.equal(sends,0);assert.match(f.replies[0].text,/多条待确认/);
 f.event.message.text='/history';f.event.message.command={name:'history'};await routeStewardIm(f.event,()=>assert.fail(),[binding],port);
 const {stewardImQuestionId}=await import('../dist/steward-im.js');assert.ok(f.replies[1].text.includes(stewardImQuestionId(a)));assert.ok(f.replies[1].text.includes(stewardImQuestionId(b)));assert.match(f.replies[1].text,/需要保留的原始长请求/);assert.match(f.replies[1].text,/\/choose/);
});

test('selecting an existing offered target passes its exact recipient and rejects a changed option reference',async()=>{
 const {stewardImQuestionId}=await import('../dist/steward-im.js');const q=question('existing',[{label:'项目A · 承接会话',target:{kind:'project',projectId:'A'},recipient:{id:'seat',token:'verified-version'}}]);
 const id=stewardImQuestionId(q),f=fixture({text:`选择 ${id} 1`});let sent;
 await routeStewardIm(f.event,()=>assert.fail(),[binding],{call:async(method,args)=>{if(method==='send'){sent=args[0];return answer();}return {messages:[],commandMessage:null,router:[q]};}});
 assert.deepEqual(sent.recipient,q.options[0].recipient);assert.deepEqual(sent.target,q.options[0].target);
 q.options[0].recipient.token='new-version';sent=undefined;
 await routeStewardIm(f.event,()=>assert.fail(),[binding],{call:async()=>({messages:[],commandMessage:null,router:[q]})});assert.equal(sent,undefined);assert.match(f.replies.at(-1).text,/选项已更新/);
});

test('explicit continuation freezes the recent central topic and duplicate deliveries reuse canonical admission',async()=>{
 const f=fixture({text:'/continue 继续中央正在讨论的内容'});let sent,sends=0;
 const port={call:async(method,args)=>{if(method==='send'){sends++;sent=args[0];return answer();}return {messages:[],commandMessage:sends?answer().commandMessage:null,topicActivity:{latestMessage:{scope:{kind:'workbench',topicId:'central-topic'}}},router:[]};}};
 await routeStewardIm(f.event,()=>assert.fail(),[binding],port);assert.equal(sent.text,'继续中央正在讨论的内容');assert.deepEqual(sent.target,{kind:'workbench',topicId:'central-topic'});assert.equal(sent.routeQuestionId,undefined);
 await routeStewardIm(f.event,()=>assert.fail(),[binding],port);assert.equal(sends,1);
});


test('the public owner route retains a disabled runtime reservation and never falls into another session',async()=>{
 const {routeConfiguredStewardIm}=await import('../dist/channels.js');const f=fixture({text:'/history',command:{name:'history'}});
 const ctx={get:name=>name==='loader'?{entries:()=>[{options:{name:'@dsh-task/task-system/plugin',config:{stewardImBindings:[binding]}}}]}:undefined};
 const outcome=await routeConfiguredStewardIm(ctx,f.event);assert.equal(outcome.by,'central-steward');assert.match(f.replies[0].text,/中央管家暂时不可用/);
 f.event.message.sender.id='unbound';assert.equal(await routeConfiguredStewardIm(ctx,f.event),undefined);assert.equal(f.replies.length,1);
});

test('the public owner route respects an explicitly removed binding over a stale live service',async()=>{
 const {routeConfiguredStewardIm}=await import('../dist/channels.js');const f=fixture();
 const ctx={get:name=>name==='loader'?{entries:()=>[{options:{name:'@dsh-task/task-system/plugin',config:{stewardImBindings:[]}}}]}:{config:{stewardImBindings:[binding]}}};
 assert.equal(await routeConfiguredStewardIm(ctx,f.event),undefined);assert.equal(f.replies.length,0);
});


test('plain slash text remains a command when the admitted Feishu paragraph has no command metadata',async()=>{
 for(const text of ['/history','/help']){
  const f=fixture({text,content:{type:'message',children:[{type:'p',children:[{type:'text',attrs:{content:text},children:[]}]}]}});
  await routeStewardIm(f.event,()=>assert.fail(),[binding],{call:async(method)=>{assert.equal(method,'reconcile');return {messages:[{role:'assistant',text:'CENTRAL_HISTORY'}],router:[]};}});
  assert.match(f.replies[0].text,/CENTRAL_HISTORY/);
 }
 const f=fixture({text:'/clear'});
 await routeStewardIm(f.event,()=>assert.fail(),[binding],{call:()=>assert.fail('unsupported command must not be sent to the model')});
 assert.match(f.replies[0].text,/不执行本机/);
});

test('a real LOADING Loader can reserve a bound chat but cannot authorize central access',async()=>{
 const {Context}=await import('@deepseek-ai/cordis');
 const {routeConfiguredStewardIm}=await import('../dist/channels.js');
 const ctx=new Context();let release,calls=0;const pending=new Promise(resolve=>release=resolve);
 const config={centralMode:'host',stewardImBindings:[binding]};
 const task=ctx.plugin({name:'active-task-fixture',apply(scope){scope.reflect.provide('taskSystem',{config,steward:{reconcile:async()=>{calls++;return {messages:[{role:'assistant',text:'ACTIVE_HISTORY'}],router:[]};}}});}});await task.await();
 const loader=ctx.plugin({name:'loading-loader-fixture',apply(scope){scope.reflect.provide('loader',{entries:()=>[{options:{name:'@dsh-task/task-system/plugin',config}}]});return pending;}});
 await new Promise(resolve=>setTimeout(resolve,0));
 try{
  assert.equal(ctx.get('loader'),undefined);assert.ok(ctx.get('loader',false));
  const f=fixture({text:'/history'});assert.equal((await routeConfiguredStewardIm(ctx,f.event)).by,'central-steward');
  assert.match(f.replies[0].text,/中央管家暂时不可用/);assert.equal(calls,0);
  f.event.message.sender.id='other';assert.equal(await routeConfiguredStewardIm(ctx,f.event),undefined);
  release();await loader.await();f.event.message.sender.id='owner';
  await routeConfiguredStewardIm(ctx,f.event);assert.match(f.replies.at(-1).text,/ACTIVE_HISTORY/);assert.equal(calls,1);
 }finally{release();await loader.await();await ctx.fiber.dispose();}
});

test('note retries across owner IM and Web use central receipts without dispatch',async()=>{
 const {DatabaseSync}=await import('node:sqlite');
 const {PersonalLedger}=await import('../dist/personal.js');
 const db=new DatabaseSync(':memory:'),ledger=new PersonalLedger({managementDatabase:()=>db,assertManagementWritable(){}});
 const text=' 记一下，培训前准备表格练习 ',f=fixture({text});
 const port={call:async(method,[input])=>{assert.equal(method,'personalCapture');return ledger.capture(input);}};
 for(let i=0;i<2;i++)await routeStewardIm(f.event,()=>assert.fail(),[binding],port);
 const web={source:'web',text,commandId:'web-1'};
 assert.deepEqual(ledger.capture(web),ledger.capture(web));
 assert.throws(()=>ledger.capture({...web,text:'changed'}));
 const rows=ledger.inbox({}).items;
 assert.equal(rows.length,2);
 assert.equal(rows[1].original,text);
 assert.ok(f.replies[0].text.includes(rows[1].id));
 assert.deepEqual(f.replies[0],f.replies[1]);
 db.close();
});
