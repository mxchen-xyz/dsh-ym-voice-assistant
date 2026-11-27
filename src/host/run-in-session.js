/**
 * 在「当前会话」背后执行一项任务并返回最终文本（单一职责）。
 * ---------------------------------------------------------------------------
 * 语音模型（阿里 Omni）当主对话；当它判断需要动手（查文件、写文档、总结），
 * 通过 function call 把任务交给这里。本模块：
 *   1. 取指定会话的 live agent（ctx.get('agents').get(sessionId)）；
 *   2. 用 agent.followup 投一条用户消息（来源标为插件，便于 UI 折叠）；
 *   3. 等 agent.whenIdle() 收敛；
 *   4. 从该会话事件日志里取这一轮最后的 assistant 文本，返回给调用方。
 *
 * 说明：
 *   - 借用会话自己的模型/工具/文件/上下文——因为就是那个会话的 agent 在跑。
 *   - 会写入会话日志一条 user 消息（用户接受“日志可有、不在列表显示”）。
 *   - 若该会话当前没有 live agent（如用户没打开它），退回一个明确错误文本。
 */
import { randomUUID } from 'node:crypto'

/** 我们写入的消息来源标记（插件生产来源）。 */
const SOURCE_KIND = 'plugin:dsh-voice-assistant'

/**
 * 构造一条“用户消息”（等价于 dsh-llm 的 createUserMessage）。
 * 手写而不 import dsh-llm：避免插件目录解析不到该内部包导致 Host 加载失败。
 * @param {string} text 消息文本
 */
function userMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: SOURCE_KIND },
  }
}

/** 轮询 whenIdle 的超时上限（毫秒），防止 agent 卡住把语音也拖住。 */
const RUN_TIMEOUT_MS = 120000

/**
 * 在指定会话执行一项任务并返回最终 assistant 文本。
 * @param {import('@deepseek-ai/cordis').Context} ctx 插件上下文
 * @param {string} sessionId 目标会话 id
 * @param {string} task 自然语言任务
 * @returns {Promise<string>} assistant 的最终回复文本（失败时为错误说明）
 */
export async function runInSession(ctx, sessionId, task) {
  if (!sessionId) return '（未指定目标会话，无法执行）'
  const agents = ctx.get('agents')
  const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
  if (!agent) return '（当前会话没有活跃的助手实例，无法在后台执行任务）'

  // 记录执行前的日志长度/当前 turn，用于之后只取“这一轮新增”的 assistant 文本
  let beforeSeq = -1
  let beforeTurn = 0
  try {
    const events = agent.session.snapshotEvents()
    beforeSeq = events.length ? events[events.length - 1].seq : -1
    for (const ev of events) {
      if (ev.type === 'turn/start' && typeof ev.data?.turn === 'number') beforeTurn = Math.max(beforeTurn, ev.data.turn)
    }
  } catch {
    /* 读不到就以全文兜底 */
  }

  // 投递任务消息（作为一条用户消息，来源标记为插件）
  agent.followup(userMessage(task))

  // 等“这一轮”跑完：轮询会话日志，等到投递之后出现新的 turn/end。
  // （不用 agent.whenIdle()：它等的是整通 agent 静默，常因其它常驻任务永不返回。）
  const ok = await waitForTurnEnd(agent, beforeTurn, RUN_TIMEOUT_MS)
  if (!ok) {
    // 超时也别丢弃结果：若已产出 assistant 文本就返回它
    const partial = extractAssistantText(agent, beforeSeq)
    if (partial && !partial.startsWith('（')) return partial
    return '（任务执行超时，未拿到结果）'
  }

  // 从新增事件里抽取最后的 assistant 文本
  return extractAssistantText(agent, beforeSeq)
}

/**
 * 轮询会话日志，等待 beforeTurn 之后出现新的 turn/end。
 * @param {object} agent 会话 agent
 * @param {number} beforeTurn 投递前的最大 turn 号
 * @param {number} timeoutMs 超时
 * @returns {Promise<boolean>} 是否等到
 */
async function waitForTurnEnd(agent, beforeTurn, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const events = agent.session.snapshotEvents()
      for (const ev of events) {
        if (ev.type === 'turn/end' && typeof ev.data?.turn === 'number' && ev.data.turn > beforeTurn) {
          return true
        }
      }
    } catch {
      /* 读失败继续等 */
    }
    await new Promise((r) => setTimeout(r, 400))
  }
  return false
}

/**
 * 从会话事件日志里取 beforeSeq 之后最后一条 assistant/message 的文本。
 * @param {object} agent 会话 agent
 * @param {number} beforeSeq 起始序号（不含）
 * @returns {string}
 */
function extractAssistantText(agent, beforeSeq) {
  let events = []
  try {
    events = agent.session.snapshotEvents()
  } catch {
    return '（无法读取会话结果）'
  }
  let text = ''
  for (const ev of events) {
    if (typeof ev.seq === 'number' && ev.seq <= beforeSeq) continue
    if (ev.type !== 'assistant/message') continue
    const t = assistantEventText(ev)
    if (t) text = t
  }
  return text || '（任务已完成，但没有产出可读文本）'
}

/**
 * 从一条 assistant/message 事件里抽取纯文本。
 * 兼容 content 数组 / message 字段等常见结构。
 * @param {object} ev 会话事件
 * @returns {string}
 */
function assistantEventText(ev) {
  const data = ev.data || ev
  const content =
    (data.message && data.message.content) ||
    data.content ||
    (data.stream && data.stream.content) ||
    []
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter((part) => part && (part.type === 'text' || typeof part.text === 'string'))
      .map((part) => part.text || '')
      .join('')
      .trim()
  }
  return ''
}
