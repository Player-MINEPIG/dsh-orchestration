import type { Context } from '@deepseek-ai/cordis';
import { createHash } from 'node:crypto';
import type { StewardSnapshot } from './steward-contracts.js';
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
/** One explicitly bound owner private chat shares the central conversation. */
export async function routeStewardIm(event: ImEvent, next: () => Promise<unknown>, bindings: StewardImBinding[], port: StewardImPort, options: {pollMs?: number; waitMs?: number; signal?: AbortSignal} = {}): Promise<unknown> {
  const m = event.message;
  if (m.sender.self || m.chat.ref.type !== 'direct' || !event.source.writable || !bindings.some(binding => binding.sourceId === m.chat.source && binding.userId === m.sender.id && binding.chatId === m.chat.ref.id)) return next();
  const outcome: Outcome = {kind:'handled',by:'central-steward'};
  const commandId = `im-${digest(m.key)}`;
  const reply = (text: string, suffix: string) => event.reply(text, {operationId:`central-steward:${commandId}:${suffix}`});
  try {
    if (m.command) {
      if (['history','历史','help','帮助'].includes(m.command.name)) {
        const snapshot = await port.call('reconcile',[{conversationId:'main',limit:12}]) as StewardSnapshot;
        await reply(snapshot.messages.map(row => `${row.role === 'user' ? '你' : '管家'} · ${row.text.slice(0,1200)}`).join('\n\n') || '中央管家还没有消息。','history');
      } else await reply('此私聊连接中央管家。发送普通消息即可继续对话，/history 查看最近记录。此入口不执行本机会话的停止、清空或重置命令。','command');
      return outcome;
    }
    if (!m.text.trim()) { await reply('此入口目前支持文字，请发送文字消息。','unsupported'); return outcome; }
    let snapshot = await port.call('send',[{conversationId:'main',commandId,text:m.text,routingMode:'auto'}]) as StewardSnapshot;
    const own = snapshot.commandMessage ?? snapshot.messages.find(row => row.commandId === commandId && row.role === 'user');
    if (!own) {
      const clarification=snapshot.router?.find(row=>row.commandId===commandId && row.phase==='clarifying');
      if(clarification){await reply(clarification.question || '请在中央管家确认这条消息的话题。','clarification');return outcome;}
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
  const port: StewardImPort = {call: async (method,args) => {
    if (deploymentPolicy(service.config).centralMode === 'host') return invokeStewardRemote(service.steward,method,args,undefined);
    const remote=ctx.get('remoteExecution')?.coordinatorLedger;
    if (!remote) throw new Error('Central steward disconnected');
    return remote.stewardCall(method,args);
  }};
  // Structural optional event port keeps IM optional for hosts without an IM bundle.
  const events = ctx as unknown as {on(name: 'im/message', listener: (event: ImEvent,next:()=>Promise<unknown>)=>Promise<unknown>, options: {prepend: boolean}): unknown};
  events.on('im/message',(event,next)=>routeStewardIm(event,next,bindings,port,{signal:shutdown.signal}),{prepend:true});
}
