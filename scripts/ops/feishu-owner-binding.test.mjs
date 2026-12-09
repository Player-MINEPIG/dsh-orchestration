import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {selectBinding,validateConfig,outputPath} from './feishu-owner-binding.mjs'
const h = x => createHash('sha256').update(x).digest('hex')
const now=1000000, phrase='管家绑定 6c1b46a995902edf'
const config={appIdHash:h('fixture-app'),challengeHash:h(phrase),issuedAt:now-1000,expiresAt:now+60000}
const session=()=>({type:'message',bot:{id:'lark:fixture',platform:'lark',config:{appId:'fixture-app'}},message:{id:'fixture-message',chat:{id:'fixture-direct',type:'direct'},sender:{id:'fixture-user'},time:now-10,content:{type:'message',attrs:{},children:[{type:'text',attrs:{content:phrase},children:[]}]}}})
test('accepts only the exact fresh direct message and returns identity metadata',()=>{
  const x=selectBinding(session(),config,now)
  assert.deepEqual(x,{bot:'lark:fixture',platform:'lark',chatId:'fixture-direct',chatType:'direct',userId:'fixture-user',messageId:'fixture-message',messageTime:now-10,capturedAt:now})
  assert.equal(outputPath,'/home/ubuntu/.dsh/support/feishu-owner-binding.json')
})
test('rejects unrelated content, applications, groups, and bots',()=>{
  for(const mutate of [s=>s.message.content.children[0].attrs.content+='x',s=>s.bot.config.appId='other',s=>s.message.chat.type='group',s=>s.message.sender.isBot=true,s=>s.bot.platform='qq',s=>s.type='reaction-added']){let s=session();mutate(s);assert.equal(selectBinding(s,config,now),undefined)}
})
test('rejects missing, invalid, future and old message timestamps',()=>{
  for(const time of [undefined,NaN,'1000000',now+1,now-1001]){let s=session();s.message.time=time;assert.equal(selectBinding(s,config,now),undefined)}
})
test('configuration expires and cannot select an output or exceed ten minutes',()=>{
  for(const c of [{...config,expiresAt:now},{...config,expiresAt:now+600001},{...config,issuedAt:now+1},{...config,output:'../../elsewhere'}, {...config,challengeHash:'x'}])assert.throws(()=>validateConfig(c,now))
})
test('official default Feishu platform retains lark app identity and is accepted',()=>{
  const s=session();s.bot.platform='feishu'
  assert.equal(selectBinding(s,config,now).platform,'feishu')
  assert.equal(selectBinding(s,config,now).bot,'lark:fixture')
})
test('rejection categories contain no message content or sender details',async()=>{
  const {inspectBinding}=await import('./feishu-owner-binding.mjs')
  let s=session();s.message.content.children[0].attrs.content='unrelated private content'
  assert.deepEqual(inspectBinding(s,config,now),{reason:'different-text'})
  s=session();s.message.chat.type='group';assert.deepEqual(inspectBinding(s,config,now),{reason:'non-direct'})
  s=session();s.bot.config.appId='different';assert.deepEqual(inspectBinding(s,config,now),{reason:'other-app'})
})
test('observer confirms registration and app status, counts only that app, and stops after one capture',async()=>{
  const {startObserver}=await import('./feishu-owner-binding.mjs')
  const handlers=new Map(),states=[],captures=[];let cleanup,closed=0
  const now=Date.now(), c={...config,issuedAt:now-1000,expiresAt:now+60000}
  const bot={...session().bot,platform:'feishu',status:1,isActive:true,selfId:'bot-self',user:{name:'fixture-bot'}}
  const ctx={get:()=>({bots:[bot]}),on(name,fn){handlers.set(name,fn);return ()=>handlers.delete(name)},effect(fn){cleanup=fn()}}
  startObserver(ctx,c,{openStatus(){},status(value){states.push(structuredClone(value))},closeStatus(){closed++},capture(value){captures.push(value)}})
  assert.equal(handlers.has('satori/receive'),true);assert.equal(states.at(-1).listening,true);assert.equal(states.at(-1).bot.platform,'feishu')
  const foreign=session();foreign.bot.config.appId='other';handlers.get('satori/receive')(foreign)
  assert.deepEqual(states.at(-1).counts,{})
  const group=session();group.bot=bot;group.message.chat.type='group';group.message.time=now;handlers.get('satori/receive')(group)
  assert.deepEqual(states.at(-1).counts,{'non-direct':1})
  const valid=session();valid.bot=bot;valid.message.time=now;handlers.get('satori/receive')(valid)
  assert.equal(captures.length,1);assert.equal(states.at(-1).phase,'captured');assert.equal(states.at(-1).listening,false)
  assert.equal(handlers.has('satori/receive'),false);assert.equal(handlers.has('satori/meta'),false);cleanup();assert.equal(closed,1)
})
