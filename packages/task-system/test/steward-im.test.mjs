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
 const f=fixture();await routeStewardIm(f.event,()=>assert.fail(),[binding],{call:async(_method,args)=>({messages:[],commandMessage:null,router:[{commandId:args[0].commandId,phase:'clarifying',question:'这条消息是否继续昨天的话题？'}]})});
 assert.equal(f.replies[0].text,'这条消息是否继续昨天的话题？');
});
