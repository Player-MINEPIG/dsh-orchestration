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
