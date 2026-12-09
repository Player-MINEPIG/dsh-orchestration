import { createHash } from 'node:crypto'
import { open } from 'node:fs/promises'
export const name = 'temporary-feishu-owner-binding'
export const inject = ['satori']
export const outputPath = '/home/ubuntu/.dsh/support/feishu-owner-binding.json'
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
export function selectBinding(session, config, now = Date.now()) {
  validateConfig(config, now)
  const m = session.message
  if (session.type !== 'message' || session.bot?.platform !== 'lark' || typeof session.bot?.id !== 'string' || !session.bot.id
      || hash(String(session.bot?.config?.appId ?? '')) !== config.appIdHash || m?.chat?.type !== 'direct'
      || m.sender?.isBot || typeof m.sender?.id !== 'string' || !m.sender.id || typeof m.chat?.id !== 'string' || !m.chat.id
      || typeof m.id !== 'string' || !m.id || !Number.isSafeInteger(m.time) || m.time < config.issuedAt || m.time > now
      || hash(plain(m.content).trim()) !== config.challengeHash) return
  return { bot: session.bot.id, platform: 'lark', chatId: m.chat.id, chatType: 'direct', userId: m.sender.id,
    messageId: m.id, messageTime: m.time, capturedAt: now }
}
export async function apply(ctx, config) {
  const now = Date.now()
  validateConfig(config, now)
  let consumed = false
  let timeout
  const off = ctx.on('satori/receive', async session => {
    if (consumed || Date.now() >= config.expiresAt) return
    const result = selectBinding(session, config)
    if (!result) return
    consumed = true
    off()
    clearTimeout(timeout)
    const file = await open(outputPath, 'wx', 0o600)
    try { await file.writeFile(JSON.stringify(result, null, 2) + '\n') } finally { await file.close() }
  })
  timeout = setTimeout(off, config.expiresAt - now)
  timeout.unref?.()
  ctx.effect(() => () => { off(); clearTimeout(timeout) })
}
