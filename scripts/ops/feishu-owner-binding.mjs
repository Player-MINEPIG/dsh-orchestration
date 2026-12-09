import { createHash } from 'node:crypto'
import { openSync, writeSync, ftruncateSync, closeSync } from 'node:fs'
export const name = 'temporary-feishu-owner-binding'
export const inject = ['satori']
export const outputPath = '/home/ubuntu/.dsh/support/feishu-owner-binding.json'
export const statusPath = '/home/ubuntu/.dsh/support/feishu-owner-binding.status.json'
const hash = value => createHash('sha256').update(value).digest('hex')
function plain(node) {
  if (typeof node === 'string') return node
  if (!node || typeof node !== 'object') return ''
  if (node.type === 'text') return String(node.attrs?.content ?? '')
  if (!['message', 'p', 'paragraph', 'br'].includes(node.type)) return '\u0000'
  return (node.children ?? []).map(plain).join('')
}
export function validateConfig(config, now = Date.now()) {
  if (!config || !/^[a-f0-9]{64}$/.test(config.appIdHash ?? '') || !/^[a-f0-9]{64}$/.test(config.challengeHash ?? '')
      || !Number.isSafeInteger(config.issuedAt) || !Number.isSafeInteger(config.expiresAt)
      || config.issuedAt > now || config.expiresAt <= now || config.expiresAt - config.issuedAt > 600000
      || config.expiresAt <= config.issuedAt || Object.keys(config).some(k => !['appIdHash', 'challengeHash', 'issuedAt', 'expiresAt'].includes(k))) throw new Error('Invalid temporary binding configuration')
}
export function inspectBinding(session, config, now = Date.now()) {
  validateConfig(config, now)
  if (!['feishu', 'lark'].includes(session.bot?.platform) || hash(String(session.bot?.config?.appId ?? '')) !== config.appIdHash) return {reason:'other-app'}
  if (session.type !== 'message') return {reason:'non-message'}
  const m = session.message
  if (m?.chat?.type !== 'direct') return {reason:'non-direct'}
  if (m.sender?.isBot) return {reason:'bot-sender'}
  if (typeof session.bot?.id !== 'string' || !session.bot.id || typeof m.sender?.id !== 'string' || !m.sender.id
      || typeof m.chat.id !== 'string' || !m.chat.id || typeof m.id !== 'string' || !m.id) return {reason:'missing-identity'}
  if (!Number.isSafeInteger(m.time)) return {reason:'invalid-timestamp'}
  if (m.time < config.issuedAt || m.time > now) return {reason:'outside-window'}
  if (hash(plain(m.content).trim()) !== config.challengeHash) return {reason:'different-text'}
  return { reason:'matched', capture:{bot:session.bot.id,platform:session.bot.platform,chatId:m.chat.id,chatType:'direct',userId:m.sender.id,messageId:m.id,messageTime:m.time,capturedAt:now} }
}
export function selectBinding(session, config, now = Date.now()) { return inspectBinding(session, config, now).capture }
export function startObserver(ctx, config, io) {
  const now = Date.now()
  validateConfig(config, now)
  io.openStatus()
  const state = {registeredAt:now,expiresAt:config.expiresAt,listening:true,phase:'listening',counts:{},bot:undefined}
  let closed=false,timeout
  const update = () => {
    if (closed) return
    const bot=ctx.get('satori')?.bots.find(bot=>hash(String(bot.config?.appId ?? ''))===config.appIdHash)
    state.bot=bot?{platform:bot.platform,status:bot.status,active:bot.isActive,hasSelfIdentity:!!bot.selfId,name:bot.user?.name}:undefined
    io.status(state)
  }
  let offReceive=()=>{},offMeta=()=>{}
  const stop = phase => {
    if (closed) return
    state.phase=phase;state.listening=false
    offReceive();offMeta();clearTimeout(timeout);update();closed=true;io.closeStatus()
  }
  try {
    offReceive=ctx.on('satori/receive',session=>{
      if (closed || Date.now()>=config.expiresAt) return
      const result=inspectBinding(session,config)
      if (result.reason==='other-app') return
      state.counts[result.reason]=(state.counts[result.reason]??0)+1
      if (!result.capture) {update();return}
      try {
        io.capture(result.capture)
        stop('captured')
      } catch {stop('capture-error')}
    })
    offMeta=ctx.on('satori/meta',update)
    timeout=setTimeout(()=>stop('expired'),config.expiresAt-now);timeout.unref?.()
    ctx.effect(()=>()=>stop(state.phase==='captured'?'captured':'disposed'))
    update()
  } catch(error) {stop('activation-error');throw error}
}

export function apply(ctx, config) {
  let statusFd
  startObserver(ctx,config,{
    openStatus(){statusFd=openSync(statusPath,'wx',0o600)},
    status(value){ftruncateSync(statusFd,0);writeSync(statusFd,JSON.stringify(value,null,2)+'\n',0,'utf8')},
    closeStatus(){closeSync(statusFd)},
    capture(value){const fd=openSync(outputPath,'wx',0o600);try{writeSync(fd,JSON.stringify(value,null,2)+'\n')}finally{closeSync(fd)}}
  })
}
