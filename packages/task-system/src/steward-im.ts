import type { Context } from '@deepseek-ai/cordis';
import { createHash } from 'node:crypto';
import type { StewardSnapshot, StewardSend } from './steward-contracts.js';
import { deploymentPolicy } from './deployment.js';
import type { TaskSystemService } from './dsh-plugin.js';
import { invokeStewardRemote, type StewardRemoteMethod } from './steward-remote.js';

export interface StewardImBinding { sourceId: string; userId: string; chatId: string }
interface ImEvent {
  message: { key: string; text: string; sender: {id: string; self: boolean}; chat: {source: string; ref: {id: string; type: string}}; command?: {name: string} };
  source: {writable?: boolean};
  reply(text: string, options: {operationId: string}): Promise<unknown>;
}
type Outcome = {kind: 'handled'; by: string} | {kind: 'ignored'};
export interface StewardImPort { call(method: StewardRemoteMethod, args: unknown[]): Promise<unknown> }
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
type PendingQuestion = StewardSnapshot['router'][number];
export const stewardImQuestionId = (question: PendingQuestion): string => digest(JSON.stringify([question.questionId,question.question,question.options])).slice(0,10);
const pendingQuestions = (snapshot: StewardSnapshot) => (snapshot.router ?? []).filter(row=>row.phase==='clarifying' && !row.parent);
function questionText(question: PendingQuestion): string {
  const id=stewardImQuestionId(question);
  const options=question.options ?? [];
  return [`待确认 ${id}`,`原请求 ${question.text.slice(0,120)}${question.text.length>120?'…':''}`,question.question,
    ...options.map((option,index)=>`${index+1}. ${option.label.slice(0,100)}\n回复 /choose ${id} ${index+1}`),
    options.some(option=>option.action==='create-topic')?`也可回复 /new ${id} 新开普通话题。`:'',
    '发送 /continue 内容 可明确续接最近中央话题。'].filter(Boolean).join('\n');
}
const help='发送普通文字与中央管家对话。/history 查看记录和待确认请求，/new 标识 新开该请求的话题，/choose 标识 序号 选择网页提供的去向，/continue 内容 续接最近中央话题。此入口不执行本机会话的停止、清空或重置命令。';
async function actionInput(text: string, commandId: string, snapshot: StewardSnapshot, port: StewardImPort): Promise<{input?: StewardSend; snapshot?: StewardSnapshot; notice?: string}> {
  if(snapshot.commandMessage) return {snapshot};
  const create=/^(?:\/new|新开普通话题)(?:\s+([a-f0-9]{10}))?$/i.exec(text);
  const choose=/^(?:\/choose|选择)\s+([a-f0-9]{10})\s+([1-4])$/i.exec(text);
  const continued=/^(?:\/continue|继续最近话题)\s+([\s\S]+)$/i.exec(text);
  const frozen=snapshot.router?.find(row=>row.commandId===commandId);
  const expectedText=continued?.[1]?.trim() ?? text;
  if(frozen) return frozen.original.text===expectedText ? {input:frozen.original} : {notice:'同一消息的内容已变化，请发送一条新消息。'};
  if(continued){
    const latest=snapshot.topicActivity?.latestMessage;
    if(!latest)return {notice:'中央管家尚无最近话题。请先发送普通文字，再按待确认提示选择。'};
    return {input:{conversationId:'main',commandId,text:continued[1]!.trim(),target:latest.scope}};
  }
  if(!create&&!choose)return {notice:help};
  const id=create?.[1]??choose?.[1];
  const questions=id?(snapshot.router??[]).filter(row=>!row.parent && stewardImQuestionId(row)===id):pendingQuestions(snapshot);
  if(questions.length!==1)return {notice:questions.length>1?'有多条待确认请求，请使用 /history 中的标识明确选择。':'此标识不存在或选项已更新，请用 /history 核对最新提示。'};
  const question=questions[0]!;
  if(question.phase==='resolved') return {snapshot:await port.call('reconcile',[{conversationId:'main',commandId:question.commandId,limit:50}]) as StewardSnapshot};
  if(question.phase!=='clarifying')return {notice:'这条请求仍在处理，请稍后用 /history 查看。'};
  const option=create?question.options.find(option=>option.action==='create-topic'):question.options[Number(choose![2])-1];
  if(!option)return {notice:'原问题没有提供这个选项，请用 /history 核对。'};
  return {input:{conversationId:'main',commandId,text,routeQuestionId:question.questionId,target:option.target,
    ...(option.recipient?{recipient:option.recipient}:{}),...(option.action==='create-topic'?{routeCreateTopic:true}:{}),}};
}
export function isStewardImBinding(event: ImEvent, bindings: StewardImBinding[]): boolean {
  const m=event.message;
  return !m.sender.self && m.chat.ref.type==='direct' && event.source.writable===true && bindings.some(binding=>binding.sourceId===m.chat.source && binding.userId===m.sender.id && binding.chatId===m.chat.ref.id);
}
/** Retain the declared reservation when the runtime is disabled or unavailable. */
export function configuredStewardImBindings(ctx: Context): StewardImBinding[] {
  const declarations=[...(ctx.get('loader',false)?.entries() ?? [])].filter(entry=>entry.options.name==='@dsh-task/task-system/plugin')
    .map(entry=>entry.options.config?.stewardImBindings).filter(Array.isArray);
  const value=declarations.at(-1) ?? ctx.get('taskSystem')?.config.stewardImBindings ?? [];
  return value.filter((binding: unknown): binding is StewardImBinding=>!!binding && typeof binding==='object' && ['sourceId','userId','chatId'].every(key=>typeof (binding as Record<string,unknown>)[key]==='string' && (binding as Record<string,string>)[key]!.length>0));
}
/** Optional public integration for another IM router; undefined means unclaimed. */
export async function routeConfiguredStewardIm(ctx: Context, event: ImEvent, options: {signal?: AbortSignal} = {}): Promise<unknown | undefined> {
  const bindings=configuredStewardImBindings(ctx);
  if(!isStewardImBinding(event,bindings))return undefined;
  const port:StewardImPort={call:async(method,args)=>{
    // A dormant declaration reserves the chat but cannot authorize a central read.
    if(ctx.get('loader',false) && !ctx.get('loader'))throw new Error('Central configuration unavailable');
    if(!isStewardImBinding(event,configuredStewardImBindings(ctx)))throw new Error('Central binding changed');
    const service=ctx.get('taskSystem');
    if(!service?.steward)throw new Error('Central steward unavailable');
    if(deploymentPolicy(service.config).centralMode==='host')return invokeStewardRemote(service.steward,method,args,undefined);
    const remote=ctx.get('remoteExecution')?.coordinatorLedger;
    if(!remote)throw new Error('Central steward disconnected');
    return remote.stewardCall(method,args);
  }};
  return routeStewardIm(event,async()=>({kind:'ignored',reason:'central-steward-unavailable'}),bindings,port,options);
}
/** One explicitly bound owner private chat shares the central conversation. */
export async function routeStewardIm(event: ImEvent, next: () => Promise<unknown>, bindings: StewardImBinding[], port: StewardImPort, options: {pollMs?: number; waitMs?: number; signal?: AbortSignal} = {}): Promise<unknown> {
  const m = event.message;
  if (!isStewardImBinding(event,bindings)) return next();
  const outcome: Outcome = {kind:'handled',by:'central-steward'};
  const commandId = `im-${digest(m.key)}`;
  const reply = (text: string, suffix: string) => event.reply(text, {operationId:`central-steward:${commandId}:${suffix}`});
  try {
    const text=m.text.trim();
    const command=m.command?.name ?? /^\/([A-Za-z0-9][A-Za-z0-9_.-]*|历史|帮助)(?=$|\s)/u.exec(text)?.[1];
    const history=command && ['history','历史','help','帮助'].includes(command);
    const action=/^(?:\/(?:new|choose|continue)(?:\s|$)|新开普通话题(?:\s|$)|选择\s|继续最近话题(?:\s|$))/.test(text);
    if (/^(?:记一下|帮我记一下|记一条|\/note(?:\s|$))/u.test(text)) {
      const receipt=await port.call('personalCapture',[{commandId,source:'feishu',text:m.text}]) as {id:string};
      if (!receipt?.id) throw Error("Missing receipt");
      await reply(`已存入个人收件箱 · ${receipt.id}，未派发。`,'capture');
      return outcome;
    }
    if(history){
      const snapshot=await port.call('reconcile',[{conversationId:'main',limit:12}]) as StewardSnapshot;
      const messages=snapshot.messages.map(row=>`${row.role==='user'?'你':'管家'} · ${row.text.slice(0,400)}${row.text.length>400?'…（完整内容在中央管家）':''}`).join('\n\n');
      const pending=pendingQuestions(snapshot).map(questionText).join('\n\n');
      await reply([messages,pending].filter(Boolean).join('\n\n') || '中央管家还没有消息。','history');return outcome;
    }
    if(command&&!action){await reply(help,'command');return outcome;}
    if(!text){await reply('此入口目前支持文字，请发送文字消息。','unsupported');return outcome;}
    let snapshot: StewardSnapshot;
    if(action){
      const view=await port.call('reconcile',[{conversationId:'main',commandId,limit:50}]) as StewardSnapshot;
      const prepared=await actionInput(text,commandId,view,port);
      if(prepared.notice){await reply(prepared.notice,'choice');return outcome;}
      snapshot=prepared.snapshot ?? await port.call('send',[prepared.input!]) as StewardSnapshot;
    } else snapshot=await port.call('send',[{conversationId:'main',commandId,text:m.text,routingMode:'auto'}]) as StewardSnapshot;
    const own = snapshot.commandMessage ?? snapshot.messages.find(row => row.commandId === commandId && row.role === 'user');
    if (!own) {
      const clarification=snapshot.router?.find(row=>row.commandId===commandId && row.phase==='clarifying');
      if(clarification){await reply(questionText(clarification),'clarification');return outcome;}
      throw new Error('中央管家未确认此消息，请稍后重试。');
    }
    const until = Date.now() + (options.waitMs ?? 90000);
    while (!options.signal?.aborted) {
      const rows = snapshot.messages.filter(row => row.replyTo === own.id && row.role !== 'user');
      const current = snapshot.commandMessage ?? snapshot.messages.find(row => row.id === own.id);
      if (current && ['completed','rejected','stopped','released'].includes(current.state.kind)) {
        const text=rows.map(row=>row.text).filter(Boolean).join('\n\n');
        await reply((text.length>14000?text.slice(0,14000)+'\n\n内容较长，完整记录请在中央管家查看。':text) || `消息已记入中央管家，状态为 ${current.state.kind}。`,'answer'); return outcome;
      }
      if (Date.now() >= until) { await reply('消息已记入中央管家，仍在处理。发送 /history 可查看最新记录。','pending'); return outcome; }
      await new Promise<void>(resolve => { const done=()=>{clearTimeout(timer);options.signal?.removeEventListener('abort',done);resolve();}; const timer=setTimeout(done,options.pollMs ?? 1500);options.signal?.addEventListener('abort',done,{once:true}); });
      if (options.signal?.aborted) return outcome;
      snapshot = await port.call('reconcile',[{conversationId:'main',commandId,limit:50}]) as StewardSnapshot;
    }
  } catch { await reply('中央管家暂时不可用，此消息没有转入本机普通会话。请稍后重试或打开中央管家核对。','unavailable'); }
  return outcome;
}
export function mountStewardIm(ctx: Context, service: TaskSystemService): void {
  const bindings = service.config.stewardImBindings ?? [];
  if (!bindings.length) return;
  const shutdown = new AbortController(); ctx.effect(() => () => shutdown.abort());
  // Structural optional event port keeps IM optional for hosts without an IM bundle.
  const events = ctx as unknown as {on(name: 'im/message', listener: (event: ImEvent,next:()=>Promise<unknown>)=>Promise<unknown>, options: {prepend: boolean}): unknown};
  events.on('im/message',async(event,next)=>(await routeConfiguredStewardIm(ctx,event,{signal:shutdown.signal})) ?? next(),{prepend:true});
}
