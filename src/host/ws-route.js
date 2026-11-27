/**
 * 浏览器 ↔ 阿里 的双向桥接（单一职责：只做 WS 端点与消息编排）。
 * ---------------------------------------------------------------------------
 * 在 DSH 的 webServer 上注册一个 upgrade 路由 /voice-assistant/ws：
 *   - 浏览器连上后，与 Host 用一套轻量 JSON 协议通信；
 *   - Host 视需要打开/关闭到阿里的 Qwen-Omni-Realtime 会话（见 ali-realtime.js）；
 *   - 浏览器只发送/接收 base64 音频与文本，永不接触 API Key。
 *
 * 浏览器 → Host 消息：
 *   { type:'getConfig' }               请求当前配置（脱敏）
 *   { type:'saveConfig', patch }       保存配置补丁（含 apiKey）
 *   { type:'start', scenarioId }       用某场景开始一通电话（连阿里）
 *   { type:'audio', data:base64 }      上传一段麦克风音频
 *   { type:'hangup' }                  挂断（关闭阿里会话）
 *
 * Host → 浏览器消息：
 *   { type:'config', data }            配置（脱敏）
 *   { type:'saved', ok }               保存结果
 *   { type:'ready' }                   阿里会话就绪，可发音频
 *   { type:'audio', data:base64 }      模型音频
 *   { type:'audioDone' }               本轮模型音频结束
 *   { type:'transcript', text }        模型回复文字增量
 *   { type:'userSpeechStart' }         检测到用户开始说话（可用于打断播放）
 *   { type:'userTranscript', text }    用户语音转写
 *   { type:'error', message }
 *   { type:'closed' }                  会话已关闭
 */
import { WebSocketServer } from 'ws'
import { loadConfig, patchConfig, toPublicConfig } from './config-store.js'
import { openRealtimeSession } from './ali-realtime.js'
import { runInSession } from './run-in-session.js'
import { runInSubagent } from './run-in-subagent.js'
import { classifyIntent } from './classify.js'
import fs from 'node:fs'
import path from 'node:path'

/** 桥接端点路径。 */
export const WS_PATH = '/voice-assistant/ws'

/** 诊断日志：追加到 $DSH_HOME/voice-assistant/debug.log（排查挂断/会话执行）。 */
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
 * 注册 WebSocket 桥接路由。
 * @param {import('@deepseek-ai/cordis').Context} ctx 插件上下文
 * @returns {() => void} 注销函数
 */
export function registerVoiceWsRoute(ctx) {
  const wss = new WebSocketServer({ noServer: true })

  const dispose = ctx.webServer.registerUpgrade({
    path: WS_PATH,
    handler(req, socket, head) {
      wss.handleUpgrade(req, socket, head, (client) => {
        handleClient(ctx, client)
      })
    },
  })

  return () => {
    dispose()
    wss.close()
  }
}

/** 给单个浏览器连接建立状态与消息处理。 */
function handleClient(ctx, client) {
  /** 当前这通电话对应的阿里会话控制对象（未通话时 null）。 */
  let session = null

  /** 本通电话绑定的目标会话 id（面板所在会话），用于“语音操作会话”。 */
  let currentSessionId = ''

  /** 本通电话的场景（供面试模式、参考作答判断）。 */
  let currentScenario = null
  /** 面试官本轮 AI 回复的文本（等音频播完后用于“问题同步主会话”判断）。 */
  let lastAiText = ''
  /** 本轮已转发给前端的音频 base64 字节数（诊断“有无音频”）。 */
  let turnAudioBytes = 0

  /** 本通电话里用户说过的句子（用于把多句拼成一个完整意图再转发）。 */
  let userSaid = []
  /** 意图判定的防抖定时器：用户停顿后再判，避免把半句拿去执行。 */
  let intentTimer = null

  /** 安全发送：连接关闭后忽略。 */
  const send = (obj) => {
    if (client.readyState === 1) client.send(JSON.stringify(obj))
  }

  /** 关闭当前阿里会话并通知浏览器。 */
  const endSession = () => {
    if (session) {
      session.close()
      session = null
      send({ type: 'closed' })
    }
  }

  client.on('message', async (raw) => {
    let msg
    try {
      msg = JSON.parse(raw.toString())
    } catch {
      return
    }

    switch (msg.type) {
      // ---- 配置 ----
      case 'getConfig':
        send({ type: 'config', data: toPublicConfig(loadConfig()) })
        break
      case 'saveConfig': {
        const next = patchConfig(msg.patch || {})
        send({ type: 'saved', ok: true })
        send({ type: 'config', data: toPublicConfig(next) })
        break
      }

      // ---- 开始一通电话 ----
      case 'start': {
        endSession()
        // 记录本通电话绑定的目标会话（客户端随 start 传来）
        currentSessionId = typeof msg.sessionId === 'string' ? msg.sessionId : ''
        const cfg = loadConfig()
        if (!cfg.apiKey) {
          send({ type: 'error', message: '未配置 API Key，请先在设置中填写' })
          return
        }
        const scenario =
          cfg.scenarios.find((s) => s.id === msg.scenarioId) ||
          cfg.scenarios.find((s) => s.id === cfg.activeScenarioId) ||
          cfg.scenarios[0]

        // 记录本通电话的场景（供“参考作答”判断）
        currentScenario = scenario || null

        try {
          session = openRealtimeSession(cfg, scenario, {
            onOpen: () => {},
            onEvent: (type) => dbg('aliEvent ' + type),
            onSessionReady: () => send({ type: 'ready' }),
            onAudioDelta: (b64) => {
              turnAudioBytes += b64 ? b64.length : 0
              send({ type: 'audio', data: b64 })
            },
            onAudioDone: () => {
              send({ type: 'audioDone' })
              dbg('turn audio done: b64len=' + turnAudioBytes)
              turnAudioBytes = 0
              // 参考作答：等面试官这一轮“说完”后，再看是不是问题并同步到主会话
              // （避免在说话/播放期间抢跑打断音频）
              if (lastAiText) {
                maybeReferenceAnswer(ctx, lastAiText, currentScenario, () => currentSessionId, send)
                lastAiText = ''
              }
            },
            onTranscript: (text) => send({ type: 'transcript', text }),
            onTranscriptDone: (text) => {
              send({ type: 'transcriptDone', text })
              // 暂存本轮 AI 说的话，等音频播完（onAudioDone）再判断是否提问
              lastAiText = (text || '').trim()
            },
            onUserSpeechStart: () => send({ type: 'userSpeechStart' }),
            onUserTranscriptDelta: (text) => send({ type: 'userTranscriptDelta', text }),
            // 用户这句话的最终转写：只显示到面板字幕。
            // （“需查”由语音模型自己调 run_in_session 触发，走 onFunctionCall 路径，
            //  不再用意图识别二次转发，避免同一句被执行两次。）
            onUserTranscript: (text) => send({ type: 'userTranscript', text }),
            // 语音模型调用 run_in_session：交给当前会话 agent 执行，结果回灌
            onFunctionCall: (name, argsText, callId) => {
              dbg('onFunctionCall name=' + name + ' callId=' + callId + ' args=' + JSON.stringify((argsText || '').slice(0, 120)))
              if (name !== 'run_in_session') return
              let task = ''
              try {
                task = JSON.parse(argsText).task || ''
              } catch {
                task = argsText
              }
              // 通知面板：正在执行会话任务（用于状态提示）
              send({ type: 'sessionTask', phase: 'running', task })
              // 用独立子 agent 执行（不占用主对话，避免卡住）
              runInSubagent(ctx, task, currentSessionId)
                .then((output) => {
                  send({ type: 'sessionTask', phase: 'done', task })
                  replyToolResult(session, callId, task, output)
                })
                .catch((e) => {
                  send({ type: 'sessionTask', phase: 'error', task })
                  replyToolResult(session, callId, task, '调度会话任务失败：' + (e && e.message ? e.message : e))
                })
            },
            onError: (message) => send({ type: 'error', message }),
            onClose: () => {
              session = null
              send({ type: 'closed' })
            },
          })
        } catch (e) {
          send({ type: 'error', message: '无法连接阿里实时语音：' + (e?.message || e) })
          session = null
        }
        break
      }

      // ---- 音频上传 ----
      case 'audio':
        if (session && msg.data) session.appendAudio(msg.data)
        break

      // ---- 挂断 ----
      case 'hangup':
        endSession()
        break

      // ---- 挂断后：把对话记录写成文件，交给当前会话 agent 读取并按结束提示词处理 ----
      case 'handleHangup': {
        const sid = typeof msg.sessionId === 'string' && msg.sessionId ? msg.sessionId : currentSessionId
        const transcript = typeof msg.transcript === 'string' ? msg.transcript : ''
        const endPrompt = typeof msg.endPrompt === 'string' ? msg.endPrompt : ''
        dbg(`handleHangup sessionId="${sid}" transcriptLen=${transcript.length} endPromptLen=${endPrompt.length}`)
        if (!transcript) { dbg('handleHangup: transcript empty, skip'); break }
        // 结束提示词为空则不处理
        handleHangupTask(ctx, sid, transcript, endPrompt).catch((e) => dbg('handleHangupTask error: ' + (e && e.message)))
        break
      }

      default:
        break
    }
  })

  client.on('close', () => {
    endSession()
  })
  client.on('error', () => {
    endSession()
  })
}

/**
 * 挂断收尾：把本次语音对话记录写成一个 Markdown 文件（放在会话工作目录内），
 * 然后交给当前会话 agent 读取该文件并按「结束提示词」处理。
 * 用文件而非把全文塞进一条 prompt：可容纳很长的对话，agent 自行读取识别。
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {string} sessionId 目标会话
 * @param {string} transcript 对话记录文本
 * @param {string} endPrompt 场景的结束提示词
 */
async function handleHangupTask(ctx, sessionId, transcript, endPrompt) {
  // 0) 结束提示词为空 → 不做任何自动处理（不写文件、不交 agent）。
  const prompt = (endPrompt || '').trim()
  if (!prompt) {
    dbg('handleHangupTask: endPrompt empty -> skip (no file, no agent task)')
    return
  }

  // 1. 定位会话工作目录（cwd）；取不到则退回临时目录
  let cwd = ''
  try {
    const agent = ctx.get('agents')?.get(sessionId)
    const session = agent?.session
    if (session) cwd = ctx.get('workingDirectory')?.get(session) ?? session.header?.cwd ?? ''
    if (!cwd) cwd = ctx.get('workingDirectory')?.defaultDirectory ?? ''
  } catch {
    /* ignore */
  }
  if (!cwd) {
    try { cwd = process.cwd() } catch { cwd = '.' }
  }
  dbg(`handleHangupTask cwd="${cwd}" sessionId="${sessionId}"`)

  // 2. 写记录文件
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const fileName = `语音通话记录-${stamp}.md`
  const absPath = path.join(cwd, fileName)
  const md = '# 语音通话记录\n\n时间：' + stamp + '\n\n' + transcript + '\n'
  try {
    await fs.promises.writeFile(absPath, md, 'utf8')
    dbg('wrote record file: ' + absPath)
  } catch (e) {
    dbg('write record failed: ' + (e && e.message) + ' -> fallback inline')
    // 写文件失败：退回把记录直接放进任务里
    await runInSession(ctx, sessionId,
      '【语音通话已结束】对话记录如下：\n\n' + transcript +
      '\n\n请按以下要求处理：\n' + prompt)
    return
  }

  // 3. 交给会话 agent：让它读取该文件并按结束提示词处理
  //    加“强隔离”前缀：避免 agent 被本会话此前的聊天上下文带偏、去回应别的，
  //    强制它只执行这一条独立任务、只输出对记录文件的处理结果。
  const task =
    '【独立任务 · 请只执行以下事项】\n' +
    '这是一条来自语音通话模块的自动任务。请**忽略本次会话此前所有的对话内容**，' +
    '不要回应之前的任何话题、不要寒暄；只完成下面这一件事，并直接给出结果。\n\n' +
    '任务：本次语音通话已结束，完整记录保存在文件 `' + fileName + '`（位于当前工作目录）。\n' +
    '请先用文件读取工具读取该文件，了解通话内容，然后按以下要求处理' +
    '：\n' + prompt +
    '\n\n只输出对上述任务的最终处理结果，不要输出执行过程、不要提及本指令。'
  const out = await runInSession(ctx, sessionId, task)
  dbg('runInSession done, outLen=' + (out ? out.length : 0) + ' head=' + JSON.stringify((out || '').slice(0, 40)))
}

/**
 * 意图分流：判断用户这句话是否需要“查会话/用工具”，需要就交会话 agent 执行并回灌语音。
 * chat 类不动（语音模型自己答，快）；只有 lookup 才付出一轮会话执行的代价。
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {() => any} getSession 取当前阿里会话对象
 * @param {() => string} getSid 取当前目标会话 id
 * @param {string} text 用户这句话
 * @param {(obj:object)=>void} send 回传面板
 */
async function routeByIntent(ctx, getSession, getSid, text, send, onConsumed) {
  const q = (text || '').trim()
  if (!q) return
  const sessionId = getSid()
  let agent
  try {
    agent = ctx.get('agents')?.get(sessionId)
  } catch {
    return
  }
  // 没有活跃会话 agent → 不做转发，让语音模型自己答
  if (!agent) return

  let intent = 'chat'
  try {
    intent = await classifyIntent(ctx, agent, q)
  } catch {
    intent = 'chat'
  }
  dbg('routeByIntent text=' + JSON.stringify(q.slice(0, 40)) + ' intent=' + intent)
  if (intent !== 'lookup') return

  // 并发保护：同一时刻只跑一个转发任务
  if (routeByIntent._busy) return
  routeByIntent._busy = true
  try {
    send({ type: 'sessionTask', phase: 'running', task: q })
    const answer = await runInSession(ctx, sessionId, q)
    send({ type: 'sessionTask', phase: 'done', task: q })
    const sess = getSession()
    if (sess && typeof sess.injectContextAndRespond === 'function') {
      sess.injectContextAndRespond(q, answer)
    }
    dbg('routeByIntent answered len=' + (answer ? answer.length : 0))
    // 已消费这段用户话，清空缓冲
    try { onConsumed && onConsumed() } catch { /* ignore */ }
  } catch (e) {
    dbg('routeByIntent error: ' + (e && e.message))
  } finally {
    routeByIntent._busy = false
  }
}

/**
 * 把工具执行结果回灌给语音模型（兼容两种注入方法，缺一不崩）。
 * @param {object|null} session 阿里会话控制对象
 * @param {string} callId 工具调用 id（function_call_output 需要）
 * @param {string} question 用户问题（inject 兜底用）
 * @param {string} output 结果文本
 */
function replyToolResult(session, callId, question, output) {
  if (!session) return
  try {
    if (typeof session.sendFunctionResult === 'function') {
      session.sendFunctionResult(callId, output)
    } else if (typeof session.injectContextAndRespond === 'function') {
      session.injectContextAndRespond(question, output)
    }
  } catch {
    /* 回灌失败不影响主流程 */
  }
}

/** 判断一句话是否是“问题”。 */
function isQuestion(text) {
  const t = (text || '').trim()
  if (!t) return false
  // 面试官“自我动作/过渡语”（去查文件、稍等、让我看看）不是问候选人 → 排除
  if (!/[?？]/.test(t) && /(我查一下|我查查|我看看|我看一下|我读|我来|让我|稍等|我找|我确认|我打开|我先看)/.test(t)) return false
  if (/[?？]/.test(t)) return true
  // 面向候选人的提问信号
  return /(你|您|请|介绍一下|说说|讲讲|谈谈|举|怎么|如何|为什么|哪些|哪个|是否|能不能|可不可以|有没有|吗|呢)/.test(t)
}

/**
 * 问题同步主会话：当语音“面试官”抛出一个问题、且场景开启了该开关，
 * 把这个问题同步发到主会话，让主会话的 assistant 作答（用户可看参考、练语速）。
 * 只在面试官这一轮“说完后”触发，避免抢音频。
 */
async function maybeReferenceAnswer(ctx, text, scenario, getSid, send) {
  if (!scenario || scenario.referenceAnswer !== true) return
  if (!isQuestion(text)) return
  const q = text.trim()
  // 只取问题核心（去掉面试官前面复述的铺垫，保留最后一个问句）
  const asked = extractQuestion(q)
  if (!asked) return
  if (maybeReferenceAnswer._last === asked) return
  maybeReferenceAnswer._last = asked
  const sid = getSid()
  if (!sid) return
  try {
    await runInSession(
      ctx,
      sid,
      '【面试模拟 · 请作答】面试官刚问了这个问题：\n「' + asked + '」\n' +
        '请你以“优秀候选人”的身份，给出一个参考答案，用于用户照着练口语。\n' +
        '要求：像真人面试当场开口说话那样，用口语、自然连贯地说出来——' +
        '不要分点、不要序号或小标题、不要“第一第二第三”这种列条；' +
        '先一句话给结论/核心，再补一两句理由或具体例子；整体 3-5 句、控制在 120 字左右，' +
        '句子短、带自然的口语连接（比如“其实…”“当时我们…”“主要是因为…”“结果…”）。' +
        '只输出这段话本身。',
    )
  } catch {
    /* ignore */
  }
}

/** 从面试官一段话里提取“问题”（取最后一个问句/含疑问词的分句）。 */
function extractQuestion(text) {
  const t = (text || '').trim()
  if (!t) return ''
  // 按句号/换行切分，取最后一个含问号或疑问词的分句
  const parts = t.split(/[\n。！!]+/).map((s) => s.trim()).filter(Boolean)
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i]
    // 跳过面试官自我动作/过渡语
    if (!/[?？]/.test(p) && /(我查一下|我查查|我看看|我看一下|我读|我来|让我|稍等|我找|我确认|我打开|我先看)/.test(p)) continue
    if (/[?？]/.test(p) || /(吗|呢|什么|怎么|为什么|如何|哪些|哪个|是否|能不能|可不可以|有没有|请|你|您|说说|讲讲|介绍|谈谈)/.test(p)) {
      return p
    }
  }
  return ''
}

