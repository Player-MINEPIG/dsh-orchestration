import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

const source=readFileSync(new URL('../src/settings-client.js',import.meta.url),'utf8');
function navigationFixture({enabled=true}={}){
 const listeners=new Set(),opens=[],tabs=[],returns=[];let current='original';
 const mounted={getSnapshot:()=>current,subscribe:fn=>{listeners.add(fn);return()=>listeners.delete(fn);}};
 const ctx={get:name=>({sidebarRight:{mounted,openTab:kind=>tabs.push({sessionId:current,kind})},sidebarRightTabs:{get:()=>enabled?{}:undefined},uiWorkspace:{openSession:async id=>opens.push(id)}})[name]};
 const begin=source.indexOf('    async function openTaskTimeline('),end=source.indexOf('    function TaskTimelineReturn(',begin);
 const apiBegin=source.indexOf('        beginTimeline: requestId =>'),apiEnd=source.indexOf('        openSession: sessionId =>',apiBegin);
 const context=vm.createContext({ctx,AbortController,setTimeout,clearTimeout,Error,setTimelineReturn:target=>returns.push(target)});
 vm.runInContext(source.slice(begin,end)+'\nlet timelineOpening;globalThis.api={'+source.slice(apiBegin,apiEnd)+'};globalThis.authorize=openTaskTimeline;globalThis.wait=waitForTimelineSession;',context);
 return {opens,tabs,returns,listeners,api:context.api,authorize:context.authorize,wait:context.wait,mounted,setSession(id){current=id;for(const listener of [...listeners])listener();}};
}

test('official timeline navigation checks task ownership before any session or tab navigation',async()=>{
 const f=navigationFixture(),input={taskId:'task',nodeId:'local',sessionId:'target',requestId:'one'};
 await assert.rejects(f.authorize(input,async()=>({allowed:false}),f.api.openTimeline,f.api.beginTimeline),/此会话不在当前任务/);
 assert.deepEqual(f.opens,[]);assert.deepEqual(f.tabs,[]);
});
test('a missing or disabled official plugin preserves the task without changing global plugin configuration',async()=>{
 const f=navigationFixture({enabled:false}),input={taskId:'task',nodeId:'local',sessionId:'target',requestId:'one'};
 const result=await f.authorize(input,async()=>({allowed:true}),f.api.openTimeline,f.api.beginTimeline);
 assert.equal(result.opened,false);assert.match(result.message,/插件 → 更多 → Timeline/);assert.deepEqual(f.opens,[]);assert.deepEqual(f.tabs,[]);
});
test('official timeline waits for the exact adopted session and records the task/project return location',async()=>{
 const f=navigationFixture(),input={taskId:'task',projectId:'project',view:'executor',sessionId:'target',requestId:'one'};
 const pending=f.authorize(input,async()=>({allowed:true}),f.api.openTimeline,f.api.beginTimeline);
 await new Promise(resolve=>setImmediate(resolve));assert.deepEqual(f.opens,['target']);assert.deepEqual(f.tabs,[]);
 f.setSession('unrelated');assert.deepEqual(f.tabs,[]);f.setSession('target');await pending;
 assert.deepEqual(f.tabs,[{sessionId:'target',kind:'timeline'}]);assert.equal(f.returns[0].taskId,'task');assert.equal(f.returns[0].projectId,'project');assert.equal(f.returns[0].view,'executor');assert.equal(f.listeners.size,0);
});
test('closing or changing task cancels an authorized request before it can navigate to a stale session',async()=>{
 const f=navigationFixture(),input={taskId:'task-a',sessionId:'session-a',requestId:'a'};let authorize;
 const pending=f.authorize(input,()=>new Promise(resolve=>authorize=resolve),f.api.openTimeline,f.api.beginTimeline);
 f.api.cancelTimeline('a');authorize({allowed:true});await assert.rejects(pending,/导航已取消/);assert.deepEqual(f.opens,[]);assert.deepEqual(f.tabs,[]);
 const next=f.authorize({...input,requestId:'b'},async()=>({allowed:true}),f.api.openTimeline,f.api.beginTimeline);await new Promise(resolve=>setImmediate(resolve));f.api.cancelTimeline('b');await assert.rejects(next,/导航已取消/);assert.equal(f.listeners.size,0);f.setSession('session-a');assert.deepEqual(f.tabs,[]);
});
test('a session adoption timeout removes its listener and cannot later open the wrong tab',async()=>{
 const f=navigationFixture(),abort=new AbortController();await assert.rejects(f.wait({mounted:f.mounted},'missing',abort.signal,5),/会话尚未就绪/);assert.equal(f.listeners.size,0);f.setSession('missing');assert.deepEqual(f.tabs,[]);
});
