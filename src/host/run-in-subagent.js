/**
 * 用 DSH 官方 subagent 能力执行语音任务（单一职责）。
 * ---------------------------------------------------------------------------
 * 语音模型调用 run_in_session 时，在当前会话下启动一个**正规子智能体**执行任务：
 *   ctx.subagents.startActivation({ provider:'spawn', parent: 当前会话agent, prompt:任务 })
 * 由 DSH 的 subagent 管理器负责：创建子会话、写 catalog/descriptor、执行、回收结果。
 * 不再自己 agents.create（那样缺结构会崩其它插件）。
 *
 * 结果从 activation.result.promise 的 SubagentResult.output 取最终文本，
 * 再交回语音模型播报。
 */
import fs from 'node:fs'
import path from 'node:path'

/** 子 agent 执行超时（毫秒）。 */
const RUN_TIMEOUT_MS = 180000

/** 诊断日志（与 ws-route 的 dbg 写同一文件）。 */
function dbg(msg) {
  try {
    const home = process.env.DSH_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh')
    const dir = path.join(home, 'voice-assistant')
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(path.join(dir, 'debug.log'), new Date().toISOString() + ' ' + msg + '\n', 'utf8')
  } catch {
    /* ignore */
  }
}

/**
 * 在当前会话下用正规子智能体执行任务，返回最终 assistant 文本。
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {string} task 任务描述
 * @param {string} parentSessionId 父会话 id（其 live agent 作为 parent）
 * @returns {Promise<string>}
 */
export async function runInSubagent(ctx, task, parentSessionId) {
  const subagents = ctx.get('subagents')
  dbg('runInSubagent start: subagents=' + !!subagents + ' hasStart=' + !!(subagents && subagents.startActivation) + ' parentSessionId=' + JSON.stringify(parentSessionId))
  if (!subagents || typeof subagents.startActivation !== 'function') {
    dbg('runInSubagent: subagents service unavailable')
    return '（subagents 服务不可用，无法执行任务）'
  }
  const agents = ctx.get('agents')
  const parent = parentSessionId && agents && typeof agents.get === 'function' ? agents.get(parentSessionId) : undefined
  if (!parent) {
    dbg('runInSubagent: no live parent agent for session ' + JSON.stringify(parentSessionId))
    return '（当前没有活跃的会话 agent 作为父级，无法启动子智能体）'
  }

  let activation
  try {
    activation = await subagents.startActivation({
      provider: 'spawn',
      label: '语音任务',
      // delivery:'caller' → 结果回到本调用方（activation.result 的 output），
      // 而不是作为消息发给父会话（默认 'parent' 会导致 result 为空）。
      delivery: 'caller',
      prompt: [{ type: 'text', text: task }],
      parent,
      signal: AbortSignal.timeout(RUN_TIMEOUT_MS),
      maxDepth: 1,
    })
    dbg('runInSubagent: activation started child=' + JSON.stringify(activation && activation.childId))
  } catch (e) {
    dbg('runInSubagent: startActivation FAILED: ' + (e && e.message ? e.message : e) + ' / ' + (e && e.code))
    return '（启动子智能体失败：' + (e && e.message ? e.message : e) + '）'
  }

  try {
    // 等子 agent 执行完成，取终态结果。
    // 注意：公开的 SubagentActivation.result 本身就是 Promise<SubagentResult>（不是 resolvers），
    // 所以直接 await activation.result，不能写 .promise（那会得 undefined 导致空结果）。
    const result = await activation.result
    const text = outputText(result)
    dbg('runInSubagent: result stopReason=' + JSON.stringify(result && result.stopReason) + ' textLen=' + (text ? text.length : 0) + ' diag=' + JSON.stringify(result && result.diagnostic))
    if (text) return text
    if (result && result.diagnostic) return '（子智能体未能完成：' + result.diagnostic + '）'
    return '（子智能体已完成，但没有产出可读文本）'
  } catch (e) {
    dbg('runInSubagent: result promise rejected: ' + (e && e.message ? e.message : e))
    return '（子智能体执行出错：' + (e && e.message ? e.message : e) + '）'
  } finally {
    // 释放这次激活
    try {
      if (typeof activation.dispose === 'function') await activation.dispose()
    } catch {
      /* ignore */
    }
  }
}

/**
 * 从 SubagentResult 的 output（ContentBlock[]）拼出纯文本。
 * @param {object} result
 * @returns {string}
 */
function outputText(result) {
  const out = result && Array.isArray(result.output) ? result.output : []
  return out
    .filter((b) => b && (b.type === 'text' || typeof b.text === 'string'))
    .map((b) => b.text || '')
    .join('')
    .trim()
}
