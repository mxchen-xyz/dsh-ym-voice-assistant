/**
 * 阿里云百炼 Qwen-Omni-Realtime 双工语音会话（单一职责：只与阿里 WSS 通信）。
 * ---------------------------------------------------------------------------
 * 协议为 OpenAI-Realtime 风格的事件 WebSocket：
 *   - 握手：wss://<host>/api-ws/v1/realtime?model=<model>，Header Authorization: Bearer <key>
 *   - 建连后收到 session.created → 发送 session.update（instructions/voice/VAD）
 *   - 持续发送 input_audio_buffer.append（base64 PCM16）上传麦克风音频
 *   - 服务端回流 response.audio.delta（base64 音频）/ response.audio_transcript.delta（文字）
 * 本模块只负责「与阿里通信」；如何桥接浏览器由上层 ws-route 处理。
 *
 * 注意：API Key 只在此模块使用，绝不下发浏览器。
 *
 * 为什么用 `ws` 库而不是 Node 全局 WebSocket：
 *   阿里需要在握手请求头里带 `Authorization: Bearer <key>`，而 Node 内置
 *   （undici）WebSocket 不支持自定义请求头；`ws` 库的客户端支持 headers。
 */
import { WebSocket } from 'ws'

/** 默认实时模型。 */
export const DEFAULT_MODEL = 'qwen3.5-omni-plus-realtime'

/**
 * 根据地域与业务空间拼出 WSS 地址。
 * @param {object} cfg { region, workspace, model }
 * @returns {string} 完整 WebSocket URL
 */
export function buildRealtimeUrl(cfg) {
  const model = cfg.model || DEFAULT_MODEL
  const modelQuery = `?model=${encodeURIComponent(model)}`
  const workspace = (cfg.workspace || '').trim()
  if (cfg.region === 'intl') {
    // 新加坡：有业务空间用专属域名，否则用通用域名
    const host = workspace
      ? `${workspace}.ap-southeast-1.maas.aliyuncs.com`
      : 'dashscope-intl.aliyuncs.com'
    return `wss://${host}/api-ws/v1/realtime${modelQuery}`
  }
  // 北京（默认）：有业务空间用专属域名，否则用通用域名
  const host = workspace
    ? `${workspace}.cn-beijing.maas.aliyuncs.com`
    : 'dashscope.aliyuncs.com'
  return `wss://${host}/api-ws/v1/realtime${modelQuery}`
}

/**
 * 构建 session.update 里的 session 配置。
 * 音频格式说明（阿里官方）：
 *   - 输入：PCM16，默认 16kHz 单声道（客户端按此采集上传）。
 *   - 输出：PCM，默认 24kHz 单声道（客户端播放器按 24k 解码）。
 *   因此这里**不覆盖** input/output 格式，使用服务端默认，避免采样率错配。
 * @param {object} cfg  完整配置（voice、model 等）
 * @param {object} scenario 当前场景（systemPrompt 作为 instructions）
 */
export function buildSessionConfig(cfg, scenario) {
  // 场景自带的人设（若有）
  const basePrompt =
    (scenario && scenario.systemPrompt) ||
    '你是一个友好的语音助手，用简短口语回答。'
  // 统一追加的「工具使用守则」——不依赖用户自己写，确保语音模型会调用 run_in_session 查证
  const toolGuide =
    '\n\n【重要：工具使用规则】\n' +
    '你有一个工具 run_in_session：它能把任务交给「当前 DSH 会话的助手」在后台执行，' +
    '那个助手可以读取本地文件、查看当前项目、运行命令、联网查询等，能力远超过你自己。\n' +
    '规则：\n' +
    '1) 凡是涉及"当前时间/日期、当前项目或工作区的内容、某个文件、具体数据、需要实时或外部信息"这类你无法直接确定的问题，' +
    '必须先调用 run_in_session 让会话助手去查，然后根据它返回的结果用口语回答用户。\n' +
    '2) 绝对不要凭空编造事实、数据或文件内容。\n' +
    '3) 也绝对不要只说"我不知道"/"我看不到"就结束——当你不确定时，应说"稍等，我查一下"，' +
    '然后调用 run_in_session 去获取真实结果，再回答。\n' +
    '4) 纯闲聊、情感陪伴、你已确知的内容，直接口语回答即可，不必调用工具。'

  return {
    modalities: ['text', 'audio'],
    voice: cfg.voice || 'Ethan',
    // 系统提示词 = 场景人设 + 工具使用守则
    instructions: basePrompt + toolGuide,
    // 开启输入语音转写，便于面板字幕显示「我」说的话
    enable_input_audio_transcription: true,
    // VAD：服务端自动判停 + 允许用户打断
    turn_detection: { type: 'server_vad' },
    // 工具：把任务转发给「当前会话 agent」执行（借用会话的模型/工具/文件）。
    tools: [
      {
        type: 'function',
        function: {
          name: 'run_in_session',
          description:
            '把任务交给当前 DSH 会话的 AI 助手在后台执行并取回结果。' +
            '该助手能读取本地文件、查看当前项目/工作区、运行命令、联网查询等。' +
            '凡是你无法直接确定的事实性问题（当前时间/日期、项目或文件内容、具体数据、需要外部信息等），' +
            '或用户让你查东西、写文件、分析项目、做总结时，都应调用本工具，而不要自己编造或直接说不知道。',
          parameters: {
            type: 'object',
            properties: {
              task: {
                type: 'string',
                description:
                  '要交给会话助手执行的完整、自包含的任务描述（用中文写清楚要查/做什么），例如"查询当前系统时间和日期"。',
              },
            },
            required: ['task'],
          },
        },
      },
    ],
  }
}

/**
 * 打开一个阿里实时语音会话。
 *
 * @param {object} cfg  完整配置
 * @param {object} scenario 当前场景
 * @param {object} handlers 事件回调：
 *   onOpen()            建连成功
 *   onSessionReady()    收到 session.updated，可开始发送音频
 *   onAudioDelta(base64) 收到一段模型音频
 *   onAudioDone()       本轮音频结束
 *   onTranscript(text)  模型回复的文本增量
 *   onUserSpeechStart() 检测到用户开始说话（可打断）
 *   onUserTranscript(text) 用户语音转写（若开启）
 *   onError(message)    出错
 *   onClose()           连接关闭
 * @returns {{ appendAudio:(base64:string)=>void, close:()=>void, isOpen:()=>boolean }}
 */
export function openRealtimeSession(cfg, scenario, handlers) {
  const url = buildRealtimeUrl(cfg)
  /** @type {WebSocket} */
  const ws = new WebSocket(url, {
    headers: { Authorization: `Bearer ${cfg.apiKey}` },
  })

  let ready = false
  // 当前正在累积的工具调用（arguments 分片到达）
  let pendingCall = { callId: '', name: '', arguments: '' }
  // 当前仍“有效、等待回灌结果”的工具调用 id 集合。
  // 一旦出现新的 response（用户又说话/新一轮回复），之前的即作废，
  // 避免把慢工具的结果贴到已失效的 function_call 上（服务端会报 rejected function_call_output）。
  const validCallIds = new Set()

  ws.addEventListener('open', () => {
    // 建连后先下发会话配置（instructions / voice / VAD）
    ws.send(JSON.stringify({ type: 'session.update', session: buildSessionConfig(cfg, scenario) }))
    handlers.onOpen?.()
  })

  ws.addEventListener('message', (ev) => {
    let msg
    try {
      msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString())
    } catch {
      return
    }
    // 诊断：报告每个事件类型（只看不常见的，避免音频/文本刷屏）
    if (!/\.delta$/.test(msg.type || '') || /function_call/.test(msg.type || '')) {
      handlers.onEvent?.(msg.type)
    }
    switch (msg.type) {
      case 'session.created':
        break
      case 'session.updated':
        ready = true
        handlers.onSessionReady?.()
        break
      // 新一轮模型回复开始：之前仍在等待回灌的工具调用即作废
      case 'response.created':
        validCallIds.clear()
        break
      case 'input_audio_buffer.speech_started':
        handlers.onUserSpeechStart?.()
        break
      // 用户语音转写（实时增量 + 最终全文）
      case 'conversation.item.input_audio_transcription.delta':
        if (msg.text) handlers.onUserTranscriptDelta?.(msg.text)
        break
      case 'conversation.item.input_audio_transcription.completed':
        handlers.onUserTranscript?.(msg.transcript || '')
        break
      // 模型音频（PCM 24k 的 base64 增量）
      case 'response.audio.delta':
        if (msg.delta) handlers.onAudioDelta?.(msg.delta)
        break
      case 'response.audio.done':
        handlers.onAudioDone?.()
        break
      // 模型回复文本（增量 + 最终全文）
      case 'response.audio_transcript.delta':
      case 'response.text.delta':
        if (msg.delta) handlers.onTranscript?.(msg.delta)
        break
      case 'response.audio_transcript.done':
      case 'response.text.done':
        if (msg.transcript || msg.text) handlers.onTranscriptDone?.(msg.transcript || msg.text)
        break
      // 工具调用：模型决定调用我们注册的 run_in_session。
      // 参数在 .delta 里累积，.done 时给出最终 arguments（部分模型在 .done 才给 name）。
      case 'response.function_call_arguments.delta':
        pendingCall.arguments += msg.delta || ''
        if (msg.call_id) pendingCall.callId = msg.call_id
        if (msg.name) pendingCall.name = msg.name
        break
      case 'response.function_call_arguments.done': {
        const callId = msg.call_id || pendingCall.callId
        const name = msg.name || pendingCall.name
        const argsText = msg.arguments || pendingCall.arguments || '{}'
        // 重置累积
        pendingCall = { callId: '', name: '', arguments: '' }
        if (name && callId) {
          validCallIds.add(callId) // 登记为“等待回灌结果”的有效调用
          handlers.onFunctionCall?.(name, argsText, callId)
        }
        break
      }
      case 'error': {
        const m = String(msg.error?.message || 'realtime error')
        // “rejected function_call_output”属于慢工具结果贴到已失效调用上的竞态；
        // 已由 sendFunctionResult 的降级逻辑规避，这里只透传、不当作致命错误处理。
        handlers.onError?.(m)
        break
      }
      default:
        break
    }
  })

  ws.addEventListener('error', () => {
    handlers.onError?.('WebSocket error')
  })

  ws.addEventListener('close', () => {
    ready = false
    handlers.onClose?.()
  })

  return {
    /** 上传一段麦克风音频（base64 PCM16）。会话未就绪时忽略。 */
    appendAudio(base64) {
      if (ws.readyState !== 1) return
      ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: base64 }))
    },
    /** 关闭会话。 */
    close() {
      try {
        ws.close()
      } catch {
        /* ignore */
      }
    },
    /** 是否已就绪（可发音频）。 */
    isOpen() {
      return ready && ws.readyState === 1
    },
    /**
     * 回传工具执行结果给模型（标准 function_call_output），并触发它续答。
     * 语音模型调了 run_in_session 后，用它把会话 agent 的结果交给模型去念。
     * @param {string} callId 工具调用的 call_id
     * @param {string} output 结果文本
     */
    sendFunctionResult(callId, output) {
      if (ws.readyState !== 1) return
      const out = String(output == null ? '' : output)
      if (validCallIds.has(callId)) {
        // 该调用仍有效：标准 function_call_output 回灌，然后触发续答
        ws.send(
          JSON.stringify({
            type: 'conversation.item.create',
            item: { type: 'function_call_output', call_id: callId, output: out },
          }),
        )
        validCallIds.delete(callId)
        ws.send(JSON.stringify({ type: 'response.create' }))
      } else {
        // 该调用已失效（新一轮已开始/已超时/已被拒）：不要再贴 function_call_output，
        // 否则服务端报 "Cannot create response after rejected function_call_output"。
        // 退化为把结果作为一条普通 assistant 消息注入，模型仍可据此续答。
        ws.send(
          JSON.stringify({
            type: 'conversation.item.create',
            item: {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'text', text: out }],
            },
          }),
        )
        ws.send(JSON.stringify({ type: 'response.create' }))
      }
    },
    /**
     * 把“用户问题 + 会话查询结果”作为一条用户消息注入，并触发语音模型据此作答。
     * （备用路径；正常走 function call 的 sendFunctionResult。）
     * @param {string} question 用户原问题
     * @param {string} answer   会话 agent 查到/执行的结果
     */
    injectContextAndRespond(question, answer) {
      if (ws.readyState !== 1) return
      const text =
        '（系统查询结果）用户刚才问：「' + question + '」。' +
        '下面是查询/执行得到的结果，请**只依据**它用口语直接回答用户，不要再说看不到或自己猜：\n' +
        answer
      ws.send(
        JSON.stringify({
          type: 'conversation.item.create',
          item: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text }],
          },
        }),
      )
      ws.send(JSON.stringify({ type: 'response.create' }))
    },
  }
}
