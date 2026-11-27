/**
 * DSH 双工语音助手 — 浏览器端（Client）插件入口
 * =============================================================================
 * 单个自包含 bundle（DSH 客户端模型要求），内部严格按职责分区：
 *   [1] 常量
 *   [2] Rpc        —— 与 Host 的 WebSocket 通道（单例，按需连接）
 *   [3] AudioEngine—— 麦克风采集（→PCM16 16k base64）与模型音频播放
 *   [4] 样式        —— 基于 DSH 主题 token 的 CSS
 *   [5] CallPanel   —— 右侧栏语音通话面板（光环 / 对话流 / 三键 / 情景抽屉）
 *   [6] SettingsPage—— 设置页（API Key / 模型 / 场景管理：系统提示词 + 结束提示词）
 *   [7] 图标          —— 设置导航图标 + composer 工具条电话图标
 *   [8] apply         —— 接线：设置 section、右栏 tab、composer 图标
 *
 * 工程结构与开发约定见 README.md。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-voice-assistant',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    // =========================================================================
    // [1] 常量
    // =========================================================================
    /** Host 桥接 WebSocket 路径（与 src/host/ws-route.js 的 WS_PATH 对齐）。 */
    const WS_PATH = '/voice-assistant/ws'
    /** 右栏 tab 的 kind 与实现 id。 */
    const TAB_KIND = 'voice-call'
    const TAB_ID = '@local/dsh-voice-assistant'
    /** 设置左侧菜单项 id。 */
    const SECTION_ID = 'voice-assistant'
    /** 样式元素 id。 */
    const STYLE_ID = 'dsh-voice-assistant-styles'

    /**
     * 计算连到 Host 的 WebSocket 地址。
     *
     * 关键（参考 dsh-better-sidebar 与 DSH 官方 stream-client 的做法）：
     *   - 桌面版页面是自定义协议 `dsh-app://app/`，`location.host` / `document.baseURI`
     *     都是 `app`，拼出的 `ws://app/...` 永远连不上（DNS 解析不了）。
     *   - 桌面 shell 通过全局 `__DSH_TRANSPORT__.streamBaseUrl` 注入 Host 真实 origin
     *     （如 http://127.0.0.1:42969）。WebSocket 必须用它作 base。
     *   - 普通 http(s) 浏览器页面没有该全局，回退 `document.baseURI`。
     * 注意：以相对路径解析（不带前导斜杠），以兼容反代目录前缀。
     */
    function wsUrl() {
      let base = ''
      const transport = globalThis.__DSH_TRANSPORT__
      if (transport && typeof transport.streamBaseUrl === 'string' && transport.streamBaseUrl) {
        base = transport.streamBaseUrl
      } else if (typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI) {
        base = document.baseURI
      } else {
        base = location.href
      }
      const raw = new URL(base, 'http://dsh.internal/')
      // 规范化成"目录 base"：去 query/hash，补尾斜杠（DSH 从目录服务 GUI）
      raw.search = ''
      raw.hash = ''
      if (!raw.pathname.endsWith('/')) raw.pathname += '/'
      const u = new URL(WS_PATH.replace(/^\/+/, ''), raw.href)
      u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:'
      return u.href
    }

    // =========================================================================
    // [2] Rpc —— 与 Host 的 WebSocket 通道
    // -------------------------------------------------------------------------
    // 单一职责：维护一条到 Host 的 WS，提供 send 与订阅。断线自动重连。
    // 浏览器与 Host 的消息协议见 src/host/ws-route.js 顶部注释。
    // =========================================================================
    function createRpc() {
      /** @type {WebSocket | null} */
      let ws = null
      let connecting = null
      const listeners = new Set()

      function emit(msg) {
        for (const fn of listeners) {
          try {
            fn(msg)
          } catch {
            /* 忽略单个订阅者异常 */
          }
        }
      }

      function ensure() {
        if (ws && ws.readyState === 1) return Promise.resolve()
        if (connecting) return connecting
        connecting = new Promise((resolve, reject) => {
          const sock = new WebSocket(wsUrl())
          sock.addEventListener('open', () => {
            ws = sock
            connecting = null
            resolve()
          })
          sock.addEventListener('message', (ev) => {
            try {
              emit(JSON.parse(ev.data))
            } catch {
              /* 忽略非法消息 */
            }
          })
          sock.addEventListener('close', () => {
            if (ws === sock) ws = null
          })
          sock.addEventListener('error', () => {
            connecting = null
            reject(new Error('无法连接 Host'))
          })
        })
        return connecting
      }

      return {
        /** 建立连接（幂等）。 */
        connect: ensure,
        /** 发送一条消息（连接未就绪时先连）。连接失败不抛出，返回 false。 */
        async send(obj) {
          try {
            await ensure()
            if (ws && ws.readyState === 1) {
              ws.send(JSON.stringify(obj))
              return true
            }
            return false
          } catch {
            return false
          }
        },
        /** 订阅 Host 消息，返回取消订阅函数。 */
        on(fn) {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
        /** 当前连接是否就绪。 */
        isOpen() {
          return !!ws && ws.readyState === 1
        },
      }
    }

    /** 全局唯一的 Rpc 实例（面板与设置页共享）。 */
    const rpc = createRpc()

    // =========================================================================
    // [3] AudioEngine —— 麦克风采集与模型音频播放
    // -------------------------------------------------------------------------
    // 单一职责：把麦克风音频转成 16kHz PCM16 的 base64 供上传；把收到的
    // base64 PCM16(24k) 音频排队播放。处理采样率转换与播放队列。
    // =========================================================================
    const TARGET_INPUT_RATE = 16000 // 阿里输入常用 16k
    const OUTPUT_RATE = 24000 // 阿里输出常用 24k

    function base64FromBytes(bytes) {
      let bin = ''
      const chunk = 0x8000
      for (let i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk))
      }
      return btoa(bin)
    }

    function bytesFromBase64(b64) {
      const bin = atob(b64)
      const out = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
      return out
    }

    /** Float32 单声道 → Int16 小端。 */
    function floatTo16BitPCM(input) {
      const out = new Int16Array(input.length)
      for (let i = 0; i < input.length; i++) {
        const s = Math.max(-1, Math.min(1, input[i]))
        out[i] = s < 0 ? s * 0x8000 : s * 0x7fff
      }
      return new Uint8Array(out.buffer)
    }

    /** 麦克风采集器：打开麦克风，按帧把 PCM16 base64 交给回调。 */
    function createMicrophone(onChunk) {
      /** @type {AudioContext | null} */
      let ctx = null
      /** @type {MediaStream | null} */
      let stream = null
      let processor = null
      let source = null
      let running = false

      async function start() {
        if (running) return
        stream = await navigator.mediaDevices.getUserMedia({ audio: true })
        ctx = new (window.AudioContext || window.webkitAudioContext)()
        source = ctx.createMediaStreamSource(stream)
        processor = ctx.createScriptProcessor(4096, 1, 1)
        const ratio = ctx.sampleRate / TARGET_INPUT_RATE
        processor.onaudioprocess = (e) => {
          const input = e.inputBuffer.getChannelData(0)
          // 简易线性降采样到 16k
          const outLen = Math.floor(input.length / ratio)
          const resampled = new Float32Array(outLen)
          for (let i = 0; i < outLen; i++) resampled[i] = input[Math.floor(i * ratio)]
          onChunk(base64FromBytes(floatTo16BitPCM(resampled)))
        }
        source.connect(processor)
        processor.connect(ctx.destination) // 需要连到 destination 才会触发
        running = true
      }

      function stop() {
        running = false
        try {
          processor?.disconnect()
          source?.disconnect()
          stream?.getTracks().forEach((t) => t.stop())
          ctx?.close()
        } catch {
          /* ignore */
        }
        processor = source = ctx = stream = null
      }

      return { start, stop, isRunning: () => running }
    }

    /** 播放器：把 base64 PCM16 音频排队播放。 */
    function createPlayer() {
      /** @type {AudioContext | null} */
      let ctx = null
      let nextTime = 0

      function ensureCtx() {
        if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)()
        // 浏览器自动播放策略：AudioContext 常处于 suspended，必须 resume 才有声
        if (ctx.state === 'suspended') { try { ctx.resume() } catch { /* ignore */ } }
        return ctx
      }

      /** 播放一段 base64 PCM16 @ OUTPUT_RATE。 */
      function enqueue(b64) {
        const bytes = bytesFromBase64(b64)
        const int16 = new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.length / 2))
        const ac = ensureCtx()
        const buf = ac.createBuffer(1, int16.length, OUTPUT_RATE)
        const ch = buf.getChannelData(0)
        for (let i = 0; i < int16.length; i++) ch[i] = int16[i] / 0x8000
        const src = ac.createBufferSource()
        src.buffer = buf
        src.connect(ac.destination)
        const now = ac.currentTime
        if (nextTime < now + 0.05) nextTime = now + 0.05
        src.start(nextTime)
        nextTime += buf.duration
      }

      /** 立即打断播放（用户说话时）。 */
      function flush() {
        if (ctx) {
          try {
            ctx.close()
          } catch {
            /* ignore */
          }
          ctx = null
          nextTime = 0
        }
      }

      return { enqueue, flush }
    }

    // =========================================================================
    // [4] 样式（DSH 主题 token）
    // =========================================================================
    const CSS_TEXT = `
/* ===== 通话面板：对齐原型图（豆包浅色粉紫风）===== */
.dshva-panel{display:flex;flex-direction:column;height:100%;position:relative;overflow:hidden;color:var(--dsw-alias-label-primary,#2a2e3e);container-type:inline-size;
  background:linear-gradient(168deg,#FBE9F1 0%,#F6EAF6 34%,#EFEAF9 62%,#F3F0F4 100%);font-size:14px}
.dshva-glow{position:absolute;inset:0;pointer-events:none;filter:blur(60px);opacity:.75;transition:opacity .5s}
.dshva-glow i{position:absolute;border-radius:50%;display:block}
.dshva-glow .g1{width:70%;height:42%;left:-14%;top:0;background:radial-gradient(closest-side,#F9D8E8,transparent 72%)}
.dshva-glow .g2{width:64%;height:40%;right:-16%;top:6%;background:radial-gradient(closest-side,#E4D9F6,transparent 72%)}
.dshva-glow .g3{width:80%;height:44%;left:8%;bottom:20%;background:radial-gradient(closest-side,#FDEBDD,transparent 72%)}
.dshva-panel-top{height:50px;display:flex;align-items:center;justify-content:space-between;padding:0 15px;flex-shrink:0;position:relative;z-index:30}
.dshva-icon-btn{width:36px;height:36px;border-radius:50%;display:flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-primary,#2a2e3e);cursor:pointer;border:none;background:transparent;transition:background .15s}
.dshva-icon-btn:hover{background:rgba(255,255,255,.6)}
.dshva-icon-btn svg{width:21px;height:21px}
/* 情景胶囊 */
.dshva-pill{height:38px;border-radius:19px;padding:0 16px;display:flex;align-items:center;gap:7px;
  background:rgba(255,255,255,.6);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);
  border:1px solid rgba(160,150,190,.18);color:var(--dsw-alias-label-primary,#2a2e3e);
  font-size:14px;font-weight:500;cursor:pointer;max-width:64%;white-space:nowrap;overflow:hidden;font-family:inherit}
.dshva-pill:hover{background:rgba(255,255,255,.85)}
.dshva-pill svg{width:15px;height:15px;flex-shrink:0}
.dshva-pill .clear{display:none;align-items:center;border-left:1px solid rgba(160,150,190,.18);margin-left:3px;padding:0 2px 0 9px;color:var(--dsw-alias-label-secondary,#83879a);font-size:14px;line-height:1}
.dshva-pill.selected .clear{display:flex}
/* 字幕开关「字」 */
.dshva-caption{font-size:21px;font-weight:600;color:var(--dsw-alias-label-primary,#2a2e3e);cursor:pointer;width:38px;height:38px;border-radius:50%;display:flex;align-items:center;justify-content:center;background:transparent;border:none;position:relative;font-family:inherit}
.dshva-caption:hover{background:rgba(255,255,255,.6)}
.dshva-caption.off{color:#B4B7C6}
.dshva-caption.off::after{content:"";position:absolute;width:26px;height:1.8px;background:#B4B7C6;transform:rotate(-38deg);border-radius:2px}
/* 模式A：纯光环 */
.dshva-halo{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:0;position:relative;padding:0 24px}
.dshva-halo.hidden{display:none}
.dshva-halo-wrap{width:262px;height:262px;max-width:70%;position:relative;display:flex;align-items:center;justify-content:center;cursor:pointer;flex-shrink:0;user-select:none}
.dshva-orb{position:absolute;inset:0;border-radius:50%;overflow:hidden;transition:opacity .5s;box-shadow:0 18px 60px rgba(200,160,220,.35);animation:dshvaOrbB 4.6s ease-in-out infinite}
.dshva-orb::before{content:"";position:absolute;inset:0;border-radius:50%;
  background:
    radial-gradient(circle at 30% 32%, rgba(246,197,224,.95) 0%, rgba(246,197,224,0) 55%),
    radial-gradient(circle at 70% 30%, rgba(210,192,244,.95) 0%, rgba(210,192,244,0) 58%),
    radial-gradient(circle at 32% 72%, rgba(252,232,206,.9) 0%, rgba(252,232,206,0) 55%),
    radial-gradient(circle at 72% 74%, rgba(196,182,240,.95) 0%, rgba(196,182,240,0) 60%),
    radial-gradient(circle at 50% 52%, rgba(226,196,236,.98) 0%, rgba(214,196,240,.92) 70%, rgba(214,196,240,.75) 100%);
  filter:blur(14px)}
@keyframes dshvaOrbB{0%,100%{transform:scale(.965)}50%{transform:scale(1.03)}}
.dshva-halo[data-state="listening"] .dshva-orb{animation:dshvaVol 1.5s ease-in-out infinite}
@keyframes dshvaVol{0%,100%{transform:scale(1)}35%{transform:scale(1.05)}65%{transform:scale(.985)}}
.dshva-halo[data-state="thinking"] .dshva-orb{animation:dshvaOrbB 2.1s ease-in-out infinite}
.dshva-halo[data-state="speaking"] .dshva-orb{animation:dshvaRhythm 1.05s ease-in-out infinite}
@keyframes dshvaRhythm{0%,100%{transform:scale(.98)}18%{transform:scale(1.06)}45%{transform:scale(1)}70%{transform:scale(1.03)}}
.dshva-halo[data-state="muted"] .dshva-orb,.dshva-halo[data-state="error"] .dshva-orb{animation:none;box-shadow:0 14px 44px rgba(150,150,165,.25)}
.dshva-halo[data-state="muted"] .dshva-orb::before,.dshva-halo[data-state="error"] .dshva-orb::before{
  background:radial-gradient(circle at 32% 34%, rgba(214,214,220,.9) 0%, rgba(214,214,220,0) 58%),radial-gradient(circle at 70% 70%, rgba(198,198,206,.9) 0%, rgba(198,198,206,0) 60%),radial-gradient(circle at 50% 52%, rgba(206,206,214,.95) 0%, rgba(200,200,208,.9) 100%)}
/* 聆听波纹 */
.dshva-ripples{position:absolute;inset:-4%;pointer-events:none;display:none}
.dshva-halo[data-state="listening"] .dshva-ripples{display:block}
.dshva-ripples span{position:absolute;inset:0;border-radius:50%;border:1.5px solid rgba(190,160,220,.45);opacity:0;animation:dshvaRipple 2.5s ease-out infinite}
.dshva-ripples span:nth-child(2){animation-delay:.83s}
.dshva-ripples span:nth-child(3){animation-delay:1.66s}
@keyframes dshvaRipple{0%{transform:scale(.82);opacity:.5}100%{transform:scale(1.26);opacity:0}}
/* 思考扫描 */
.dshva-sweep{position:absolute;inset:-3%;border-radius:50%;opacity:0;pointer-events:none;
  background:conic-gradient(from 0deg,transparent 0deg,transparent 285deg,rgba(255,255,255,.9) 335deg,transparent 360deg);
  -webkit-mask:radial-gradient(circle,transparent 40%,#000 56%,transparent 74%);mask:radial-gradient(circle,transparent 40%,#000 56%,transparent 74%);filter:blur(4px)}
.dshva-halo[data-state="thinking"] .dshva-sweep{opacity:1;animation:dshvaSpin 2.2s linear infinite}
@keyframes dshvaSpin{to{transform:rotate(360deg)}}
/* 错误感叹号 + 前往设置 */
.dshva-err-badge{position:absolute;width:54px;height:54px;border-radius:50%;background:#fff;color:#5A5D6E;display:none;align-items:center;justify-content:center;font-size:27px;font-weight:700;box-shadow:0 10px 32px rgba(120,90,150,.16);z-index:5}
.dshva-halo[data-state="error"] .dshva-err-badge{display:flex}
.dshva-goto{display:none;margin-top:13px;font-size:12.5px;color:#fff;background:linear-gradient(130deg,#C99BC0,#9B8ED8);border:none;border-radius:99px;padding:8px 20px;cursor:pointer;font-weight:500;font-family:inherit}
.dshva-halo[data-state="error"] .dshva-goto{display:block}
/* 状态点 + 文案 */
.dshva-dots{display:flex;gap:9px;margin:40px 0 14px}
.dshva-dots i{width:9px;height:9px;border-radius:50%;background:#6E7182}
.dshva-halo[data-state="listening"] .dshva-dots i,.dshva-halo[data-state="thinking"] .dshva-dots i,.dshva-halo[data-state="speaking"] .dshva-dots i{animation:dshvaDot 1.15s ease-in-out infinite}
.dshva-halo[data-state="listening"] .dshva-dots i:nth-child(2),.dshva-halo[data-state="thinking"] .dshva-dots i:nth-child(2),.dshva-halo[data-state="speaking"] .dshva-dots i:nth-child(2){animation-delay:.19s}
.dshva-halo[data-state="listening"] .dshva-dots i:nth-child(3),.dshva-halo[data-state="thinking"] .dshva-dots i:nth-child(3),.dshva-halo[data-state="speaking"] .dshva-dots i:nth-child(3){animation-delay:.38s}
@keyframes dshvaDot{0%,100%{transform:translateY(0);opacity:.45}45%{transform:translateY(-4px);opacity:1}}
.dshva-status{font-size:17px;color:var(--dsw-alias-label-primary,#2a2e3e);text-align:center;min-height:24px}
.dshva-halo[data-state="muted"] .dshva-status,.dshva-halo[data-state="error"] .dshva-status{color:var(--dsw-alias-label-secondary,#83879a)}
/* 模式B：对话流（沉底） */
.dshva-flow{flex:1;display:flex;flex-direction:column;min-height:0;position:relative;width:100%}
.dshva-flow-scroll{flex:1;overflow-y:auto;padding:20px 15% 12px;display:flex;flex-direction:column;scroll-behavior:smooth}
.dshva-flow-scroll::-webkit-scrollbar{width:0}
.dshva-line{margin:0 0 30px;animation:dshvaFade .35s ease;word-break:break-word;white-space:pre-wrap;letter-spacing:.1px}
.dshva-line:first-child{margin-top:auto}
@keyframes dshvaFade{from{opacity:0;transform:translateY(7px)}to{opacity:1;transform:none}}
.dshva-line.me{font-size:18px;line-height:1.55;color:#9BA0AC;font-weight:400}
.dshva-line.ai{font-size:20px;line-height:1.55;color:var(--dsw-alias-label-primary,#2a2e3e);font-weight:500}
.dshva-line.sep{text-align:center;font-size:13px;color:#A3A7B4;margin:30px 0}
.dshva-line.temp{font-size:18px;line-height:1.55;color:#C9CCD8;font-weight:400}
.dshva-line.ref{font-size:14px;line-height:1.6;color:#43506b;background:rgba(120,150,220,.10);border-left:3px solid rgba(90,130,220,.5);border-radius:8px;padding:8px 12px;margin:0 0 20px}
.dshva-flow-foot{flex-shrink:0;padding:4px 0 2px;display:flex;flex-direction:column;align-items:center}
.dshva-flow-foot .dshva-dots{margin:6px 0 10px}
.dshva-flow-foot .dshva-status{font-size:15px}
/* 底部三键 */
.dshva-keys{display:flex;align-items:center;justify-content:center;gap:24px;padding:14px 0 6px;flex-shrink:0;position:relative;z-index:20}
.dshva-key{border-radius:50%;border:none;display:flex;align-items:center;justify-content:center;cursor:pointer;position:relative;transition:transform .18s cubic-bezier(.34,1.56,.64,1),background .2s,box-shadow .2s;flex-shrink:0;font-family:inherit}
.dshva-key:active{transform:scale(.92)}
.dshva-key svg{width:24px;height:24px}
.dshva-key .lbl{position:absolute;top:calc(100% + 8px);left:50%;transform:translateX(-50%);font-size:11px;color:var(--dsw-alias-label-tertiary,#B4B7C6);white-space:nowrap}
.dshva-key.mic{width:64px;height:64px;background:#fff;color:#1B1F27;box-shadow:0 6px 20px rgba(150,110,170,.18)}
.dshva-key.mic .ic-stop{display:none}
.dshva-key.mic.recording{width:68px;height:68px;background:var(--dsw-static-blue-500,#4176e6);color:#fff;box-shadow:0 8px 24px rgba(65,118,230,.4)}
.dshva-key.mic.recording .ic-mic{display:none}
.dshva-key.mic.recording .ic-stop{display:block}
.dshva-key.mic.mic-disabled{background:#E9E6EC;color:#B4B7C6;box-shadow:none;cursor:not-allowed}
.dshva-key.mic.mic-disabled svg{opacity:.5}
.dshva-key.mute,.dshva-key.end{width:60px;height:60px}
.dshva-key.mute{background:#E9E6EC;color:#3A3D4D}
.dshva-key.mute .ic-sound{display:none}
.dshva-key.mute.muted-on{background:#3A3D4D;color:#fff}
.dshva-key.mute.muted-on .ic-muted{display:none}
.dshva-key.mute.muted-on .ic-sound{display:block}
.dshva-key.end{background:#E9E6EC;color:#E0343B}
.dshva-key.end svg{width:26px;height:26px;stroke-width:2.6}
.dshva-gen{text-align:center;font-size:11.5px;color:var(--dsw-alias-label-tertiary,#B4B7C6);padding:20px 0 16px;flex-shrink:0}
/* 会话标题栏右侧工具区的电话按钮 */
.dshva-header-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:none;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary,#61666b);cursor:pointer;font-family:inherit}
.dshva-header-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06));color:var(--dsw-alias-label-primary,#0f1115)}
.dshva-header-btn svg{width:18px;height:18px;display:block}
/* 更多菜单 */
.dshva-menu{position:absolute;top:54px;left:12px;width:210px;background:rgba(255,252,253,.92);backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);border:1px solid rgba(160,150,190,.18);border-radius:16px;box-shadow:0 10px 32px rgba(120,90,150,.16);padding:6px;z-index:60}
.dshva-menu-item{display:flex;align-items:center;gap:10px;padding:10px 12px;border-radius:10px;font-size:13px;color:var(--dsw-alias-label-primary,#2a2e3e);cursor:pointer}
.dshva-menu-item:hover{background:rgba(255,255,255,.65)}
.dshva-menu-item.danger{color:#E0343B}
/* 情景抽屉 */
.dshva-mask{position:absolute;inset:0;background:rgba(90,60,110,.14);backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);z-index:40;opacity:0;pointer-events:none;transition:opacity .25s}
.dshva-mask.open{opacity:1;pointer-events:auto}
.dshva-sheet{position:absolute;left:0;right:0;bottom:0;z-index:45;background:rgba(255,252,253,.92);backdrop-filter:blur(24px);-webkit-backdrop-filter:blur(24px);border-radius:22px 22px 0 0;box-shadow:0 -14px 44px rgba(120,90,150,.18);padding:10px 18px 26px;transform:translateY(105%);transition:transform .3s cubic-bezier(.32,.72,.35,1)}
.dshva-sheet.open{transform:translateY(0)}
.dshva-drag{width:38px;height:4.5px;border-radius:4px;background:rgba(160,150,190,.18);margin:0 auto 13px}
.dshva-sheet-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:14px}
.dshva-sheet-head .t{font-size:16px;font-weight:600;color:var(--dsw-alias-label-primary,#2a2e3e)}
.dshva-sheet-head .cancel{font-size:13px;color:var(--dsw-alias-label-tertiary,#B4B7C6);cursor:pointer;background:none;border:none;padding:4px;font-family:inherit}
.dshva-sc-grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.dshva-sc-card{border-radius:16px;padding:15px;cursor:pointer;background:rgba(255,255,255,.62);border:1.5px solid transparent;position:relative;transition:all .15s;text-align:left;font-family:inherit}
.dshva-sc-card:hover{background:rgba(255,255,255,.9)}
.dshva-sc-card:active{transform:scale(.97)}
.dshva-sc-card .ico{font-size:26px;line-height:1;margin-bottom:9px}
.dshva-sc-card .nm{font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary,#2a2e3e);margin-bottom:4px}
.dshva-sc-card .ds{font-size:11px;color:var(--dsw-alias-label-tertiary,#B4B7C6);line-height:1.5}
.dshva-sc-card.current{background:rgba(255,255,255,.95);border-color:rgba(155,142,216,.6);box-shadow:0 8px 24px rgba(155,142,216,.2)}
.dshva-sc-badge{position:absolute;top:10px;right:10px;width:20px;height:20px;border-radius:50%;background:linear-gradient(135deg,#C99BC0,#9B8ED8);display:none;align-items:center;justify-content:center}
.dshva-sc-card.current .dshva-sc-badge{display:flex}
.dshva-sc-badge svg{width:11px;height:11px;color:#fff}
/* ===== 宽屏模式：面板宽度超出手机常规宽度（>480px）时，放大光环、舒展三键、整体更疏朗 ===== */
@container (min-width: 480px) {
  .dshva-halo{padding:0 32px}
  .dshva-halo-wrap{width:min(60%,360px);height:min(60%,360px);max-width:360px;max-height:360px}
  .dshva-dots{gap:12px;margin:48px 0 18px}
  .dshva-dots i{width:11px;height:11px}
  .dshva-status{font-size:19px}
  .dshva-keys{gap:48px;padding:20px 0 10px}
  .dshva-key.mic{width:76px;height:76px}
  .dshva-key.mic.recording{width:80px;height:80px}
  .dshva-key.mute,.dshva-key.end{width:70px;height:70px}
  .dshva-key svg{width:28px;height:28px}
  .dshva-key .lbl{font-size:12px;top:calc(100% + 10px)}
  .dshva-gen{padding:26px 0 20px;font-size:12px}
  .dshva-panel-top{padding:0 24px}
  /* 对话流：放宽并居中限宽，更接近大屏阅读 */
  .dshva-flow-scroll{padding:28px 15% 16px}
  .dshva-line.ai{font-size:22px}
  .dshva-line.me,.dshva-line.temp{font-size:19px}
  .dshva-flow-foot .dshva-status{font-size:16px}
}
/* 设置页 */
.dshva-root{display:flex;flex-direction:column;gap:16px;padding:8px 4px 32px;max-width:760px;color:var(--dsw-alias-label-primary,#0f1115)}
.dshva-card{border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));border-radius:12px;padding:15px 16px;background:var(--dsw-alias-bg-layer-1,#fff);display:flex;flex-direction:column;gap:10px}
.dshva-card h3{margin:0;font-size:14px;font-weight:600}
.dshva-field{display:flex;flex-direction:column;gap:5px}
.dshva-field label{font-size:12px;color:var(--dsw-alias-label-secondary,#61666b)}
.dshva-input,.dshva-select,.dshva-text{height:34px;border-radius:8px;border:1px solid var(--dsw-alias-border-l3,rgba(0,0,0,.12));background:var(--dsw-alias-bg-base,#fff);color:inherit;padding:0 10px;font-size:13px;font-family:inherit}
.dshva-text{height:auto;min-height:64px;padding:8px 10px;resize:vertical;line-height:1.5}
.dshva-row2{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.dshva-btn{height:32px;padding:0 14px;border-radius:8px;border:1px solid var(--dsw-alias-border-l3,rgba(0,0,0,.12));background:var(--dsw-alias-bg-base,#fff);color:inherit;font-size:13px;cursor:pointer;font-family:inherit}
.dshva-btn.primary{background:var(--dsw-static-deepseek-500,#4176e6);border-color:transparent;color:#fff}
.dshva-btn.danger{color:var(--dsw-alias-state-error-primary,#ba2723)}
.dshva-btn:disabled{opacity:.5;cursor:not-allowed}
.dshva-actions{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.dshva-hint{font-size:12px;color:var(--dsw-alias-label-tertiary,#979aa0)}
.dshva-saved{color:var(--dsw-alias-state-success-primary,#3fa37a);font-size:12.5px}
.dshva-sc-edit{border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:12px;display:flex;flex-direction:column;gap:8px;background:var(--dsw-alias-bg-layer-2,#f9fafb)}
`

    /** 注入样式表并注册卸载清理。 */
    function ensureStyles(ctx) {
      if (document.getElementById(STYLE_ID)) return
      const el = document.createElement('style')
      el.id = STYLE_ID
      el.textContent = CSS_TEXT
      document.head.appendChild(el)
      ctx.effect(() => () => document.getElementById(STYLE_ID)?.remove(), 'voice-assistant: styles')
    }

    // 图标（内联 SVG）
    const IC = {
      more: () => h('svg', { viewBox: '0 0 24 24', fill: 'currentColor', width: 20, height: 20 }, [5, 12, 19].map((cx) => h('circle', { key: cx, cx, cy: 12, r: 1.7 }))),
      grid: () => h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, width: 15, height: 15 }, [3, 14].map((x) => [3, 14].map((y) => h('rect', { key: x + '-' + y, x, y, width: 7, height: 7, rx: 2 })))),
      mic: () => h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round' }, [h('path', { key: 'a', d: 'M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z' }), h('path', { key: 'b', d: 'M19 10v2a7 7 0 0 1-14 0v-2' }), h('path', { key: 'c', d: 'M12 19v3' })]),
      stop: () => h('svg', { viewBox: '0 0 24 24', fill: 'currentColor' }, h('rect', { x: 6.5, y: 6.5, width: 11, height: 11, rx: 2.5 })),
      mute: (on) => on
        ? h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' }, [h('path', { key: 'a', d: 'M11 5 6 9H3a1 1 0 0 0-1 1v4a1 1 0 0 0 1 1h3l5 4V5Z' }), h('path', { key: 'b', d: 'm17 9 4 6M21 9l-4 6' })])
        : h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' }, [h('path', { key: 'a', d: 'M11 5 6 9H3a1 1 0 0 0-1 1v4a1 1 0 0 0 1 1h3l5 4V5Z' }), h('path', { key: 'b', d: 'M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13' })]),
      end: () => h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' }, [h('path', { key: 'a', d: 'M18 6 6 18M6 6l12 12' })]),
      check: () => h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 3, strokeLinecap: 'round', strokeLinejoin: 'round' }, h('path', { d: 'M20 6 9 17l-5-5' })),
      phone: () => h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', width: 20, height: 20 }, h('path', { d: 'M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 1.9.7 2.8a2 2 0 0 1-.5 2.1L8.1 9.9a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.8.7a2 2 0 0 1 1.7 2z' })),
    }

    // =========================================================================
    // [5] CallPanel —— 右侧栏语音通话面板
    // -------------------------------------------------------------------------
    // 单一职责：渲染通话界面并驱动本地状态；音频与协议经 rpc 交给 Host。
    // 状态：idle / listening / thinking / speaking / error；字幕开关；情景。
    // =========================================================================
    function CallPanel(props) {
      // 取当前会话 id（调用时实时取）：优先框架传给 slot body 的 sessionId，
      // 否则用 uiSession/sessions 的权威当前会话（noteboard 同款），最后兜底。
      const resolveSessionId = () =>
        (props && (props.sessionId || (props.tab && props.tab.sessionId) || (props.standard && props.standard.sessionId))) ||
        getCurrentSessionId() ||
        ''
      const [state, setState] = React.useState('idle')
      const [muted, setMuted] = React.useState(false)
      const [captions, setCaptions] = React.useState(true)
      const [flow, setFlow] = React.useState([]) // {type:'me'|'ai'|'sep'|'temp', text}
      const [cfg, setCfg] = React.useState(null) // 脱敏配置
      const [sheetOpen, setSheetOpen] = React.useState(false)
      const [menuOpen, setMenuOpen] = React.useState(false)
      const [errMsg, setErrMsg] = React.useState('')
      /** 是否处于通话中（麦克风开着、阿里会话活跃）。驱动麦克风键稳定外观。 */
      const [inCall, setInCall] = React.useState(false)
      /** 挂断后的「结束处理」卡片：{ prompt, transcript, scenarioName } 或 null。 */
      const [endCard, setEndCard] = React.useState(null)

      // 用 ref 持有音频引擎与会话标记，避免重渲染丢失
      const micRef = React.useRef(null)
      const playerRef = React.useRef(null)
      // 阿里会话是否已建立（首次点麦克风才建立；暂停/继续复用同一会话，保留上下文）
      const sessionStartedRef = React.useRef(false)
      const stateRef = React.useRef(state)
      stateRef.current = state

      // 对话流滚动容器 ref：新消息到达时自动滚到底
      const flowScrollRef = React.useRef(null)

      const flowRef = React.useRef(flow)
      flowRef.current = flow

      // flow 更新后自动滚动到底部（对齐豆包：新句自动往下贴）
      React.useEffect(() => {
        const el = flowScrollRef.current
        if (el) el.scrollTop = el.scrollHeight
      }, [flow])

      /** 向对话流追加一行。 */
      const pushFlow = (type, text) => setFlow((prev) => [...prev, { type, text }])

      // 初始化：取配置 + 订阅 Host 消息
      React.useEffect(() => {
        const off = rpc.on((msg) => {
          switch (msg.type) {
            case 'config':
              setCfg(msg.data)
              break
            case 'ready':
              setState('listening')
              break
            case 'audio':
              // 收到 AI 音频：进入"说话"态并播放
              playerRef.current?.enqueue(msg.data)
              setState('speaking')
              break
            case 'audioDone':
              // 本轮 AI 说完：若麦克风仍开着（通话中），回到"聆听"等用户继续说，
              // 而不是回待机——这样可连续多轮，无需重新点麦克风。
              setState((s) => (micRef.current && micRef.current.isRunning() ? 'listening' : (s === 'speaking' ? 'idle' : s)))
              break
            case 'transcript':
              // 模型回复的增量文本：若上一条是"实时中的 AI 行"则续写，否则新起
              setFlow((prev) => {
                const last = prev[prev.length - 1]
                if (last && last.type === 'ai' && last._live) {
                  const copy = prev.slice(0, -1)
                  return [...copy, { type: 'ai', text: last.text + msg.text, _live: true }]
                }
                return [...prev, { type: 'ai', text: msg.text, _live: true }]
              })
              setState('speaking')
              break
            case 'transcriptDone':
              // 模型回复的最终全文：定稿（去掉 _live），避免增量拼接残缺
              setFlow((prev) => {
                const last = prev[prev.length - 1]
                if (last && last.type === 'ai' && last._live) {
                  return [...prev.slice(0, -1), { type: 'ai', text: msg.text }]
                }
                if (last && last.type === 'ai' && last.text === msg.text) return prev
                return [...prev, { type: 'ai', text: msg.text }]
              })
              break
            case 'userTranscriptDelta':
              // 用户说话的实时识别（临时行，随识别不断刷新）
              setFlow((prev) => {
                const last = prev[prev.length - 1]
                if (last && last.type === 'temp') {
                  return [...prev.slice(0, -1), { type: 'temp', text: msg.text }]
                }
                return [...prev, { type: 'temp', text: msg.text }]
              })
              break
            case 'userTranscript':
              // 用户这句话的最终识别：替换掉临时行
              setFlow((prev) => {
                const copy = prev.filter((l) => l.type !== 'temp')
                return [...copy, { type: 'me', text: msg.text }]
              })
              break
            case 'userSpeechStart':
              // 用户说话打断：清空播放队列
              playerRef.current?.flush()
              break
            case 'sessionTask':
              // 语音模型把任务交给会话 agent 执行时的状态提示
              if (msg.phase === 'running') {
                setState('thinking')
                setErrMsg('')
              }
              break
            case 'referenceAnswer':
              // 面试官提问 → 会话 agent 给出的参考答案，显示到字幕流（不念出来）
              if (msg.phase === 'running') {
                setFlow((prev) => [...prev, { type: 'ref', text: '（参考答案生成中…）', _refPending: true }])
              } else if (msg.phase === 'done') {
                setFlow((prev) => {
                  const copy = prev.filter((l) => !l._refPending)
                  return [...copy, { type: 'ref', text: '参考答案：' + (msg.answer || '（无）') }]
                })
              } else if (msg.phase === 'error') {
                setFlow((prev) => prev.filter((l) => !l._refPending))
              }
              break
            case 'error':
              setErrMsg(msg.message || '出错')
              setState('error')
              break
            case 'closed':
              sessionStartedRef.current = false
              setInCall(false)
              setState('idle')
              break
            default:
              break
          }
        })
        // 订阅后再请求配置（避免竞态）
        rpc.send({ type: 'getConfig' }).then((ok) => {
          if (!ok) {
            setErrMsg('无法连接 Host（' + wsUrl() + '）')
            setState('error')
          }
        })
        return () => off()
      }, [])

      const scenario = cfg?.scenarios?.find((s) => s.id === cfg.activeScenarioId)

      /** 开始/继续聆听：首次建立阿里会话，之后复用同一会话（保留上下文）；麦克风常开支持多轮。 */
      async function startListening() {
        setErrMsg('')
        if (muted) setMuted(false)
        // 麦克风已在跑 → 幂等返回
        if (micRef.current && micRef.current.isRunning()) return
        if (!playerRef.current) playerRef.current = createPlayer()
        // 仅首次（或上一通已挂断）才建立阿里会话；暂停后继续不重开，保留对话上下文
        if (!sessionStartedRef.current) {
          const ok = await rpc.send({ type: 'start', scenarioId: cfg?.activeScenarioId, sessionId: resolveSessionId() })
          if (!ok) {
            setErrMsg('无法连接 Host，无法开始通话。')
            setState('error')
            return
          }
          sessionStartedRef.current = true
        }
        setState('listening')
        // 开麦并把音频持续发给 Host（VAD 在服务端自动断句，支持多轮）
        if (!micRef.current) {
          micRef.current = createMicrophone((b64) => rpc.send({ type: 'audio', data: b64 }))
        }
        try {
          await micRef.current.start()
          setInCall(true)
        } catch (e) {
          setErrMsg('无法使用麦克风：' + (e?.message || e))
          setState('error')
          setInCall(false)
        }
      }

      /** 停止聆听（暂停麦克风，保留阿里会话，可再次点麦克风继续）。 */
      function stopListening() {
        micRef.current?.stop()
        setInCall(false)
        setState('idle')
      }

      /** 麦克风键：未通话→开始（常开麦连续对话）；通话中→暂停麦克风。 */
      function onMic() {
        if (micRef.current && micRef.current.isRunning()) stopListening()
        else startListening()
      }

      /** 挂断：停麦、停播、关闭阿里会话；把「对话记录 + 结束提示词」交给当前会话处理；关闭面板窗口。 */
      function hangup() {
        micRef.current?.stop()
        playerRef.current?.flush()
        rpc.send({ type: 'hangup' })
        sessionStartedRef.current = false
        setInCall(false)
        setState('idle')
        // 生成本次对话记录。仅当该场景配置了「结束提示词」时才交给会话处理；
        // 结束提示词为空 → 不做任何后处理（符合“不需要做什么”）。
        const sc = cfg?.scenarios?.find((s) => s.id === cfg.activeScenarioId)
        const endPrompt = (sc && sc.endPrompt) || ''
        const transcript = flow
          .filter((l) => l.type === 'me' || l.type === 'ai')
          .map((l) => (l.type === 'me' ? '我：' : '助手：') + l.text)
          .join('\n')
        if (transcript && endPrompt.trim()) {
          rpc.send({
            type: 'handleHangup',
            transcript,
            endPrompt,
            sessionId: resolveSessionId(),
          })
        }
        // 关闭语音面板窗口（右栏 tab）
        try {
          closePanelSelf?.()
        } catch {
          /* ignore */
        }
      }

      /** 切换静音。 */
      function toggleMute() {
        setMuted((m) => {
          const next = !m
          if (next) {
            micRef.current?.stop()
            setInCall(false)
          }
          return next
        })
      }

      /** 选择情景：写入本地并让 Host 持久化。 */
      function pickScenario(sc) {
        setSheetOpen(false)
        setCfg((prev) => ({ ...prev, activeScenarioId: sc.id }))
        rpc.send({ type: 'saveConfig', patch: { activeScenarioId: sc.id } })
        if (sc.opener) {
          setFlow((prev) => [...prev, { type: 'sep', text: sc.name }, { type: 'ai', text: sc.opener }])
        }
      }

      /** 清除情景。 */
      function clearScenario() {
        setCfg((prev) => ({ ...prev, activeScenarioId: '' }))
        rpc.send({ type: 'saveConfig', patch: { activeScenarioId: '' } })
      }

      const hasFlow = captions && flow.length > 0
      // 显示状态：静音时统一显示 muted（除非出错）
      const displayState = state === 'error' ? 'error' : muted ? 'muted' : state
      const statusText =
        state === 'error' ? errMsg || '无法使用麦克风'
          : muted ? '已静音 · 点麦克风取消'
          : state === 'idle' ? (scenario?.hint || '你可以开始说话')
          : state === 'listening' ? '正在听…'
          : state === 'thinking' ? '助手正在思考…'
          : state === 'speaking' ? '助手说话中…'
          : '你可以开始说话'

      // —— 顶部栏（对齐原型：… / 情景胶囊 / 字）
      const top = h('div', { className: 'dshva-panel-top' },
        h('button', { className: 'dshva-icon-btn', onClick: () => setMenuOpen((v) => !v), title: '更多' }, IC.more()),
        h('button', {
          className: 'dshva-pill' + (scenario ? ' selected' : ''),
          onClick: () => setSheetOpen(true),
        },
          IC.grid(),
          h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis' } }, scenario ? `${scenario.icon || ''} ${scenario.name}` : '选择情景'),
          h('span', { className: 'clear', onClick: (e) => { e.stopPropagation(); clearScenario() } }, '✕'),
        ),
        h('button', { className: 'dshva-caption' + (captions ? '' : ' off'), onClick: () => setCaptions((c) => !c), title: '字幕开关' }, '字'),
      )

      // —— 更多菜单（对齐原型）
      const menu = menuOpen && h('div', { className: 'dshva-menu' },
        menuItem('清空对话', () => { setMenuOpen(false); setFlow([]) }, true),
      )

      // —— 主体：对话流 or 纯光环
      const body = hasFlow
        ? h('div', { className: 'dshva-flow' },
            h('div', { className: 'dshva-flow-scroll', ref: flowScrollRef },
              flow.map((line, i) => h('p', { key: i, className: 'dshva-line ' + line.type }, line.text)),
            ),
            h('div', { className: 'dshva-flow-foot' },
              h('div', { className: 'dshva-dots' }, [0, 1, 2].map((i) => h('i', { key: i }))),
              h('div', { className: 'dshva-status' }, statusText),
            ),
          )
        : h('div', { className: 'dshva-halo', 'data-state': displayState },
            h('div', { className: 'dshva-halo-wrap', onClick: onMic, title: '点击 = 开始 / 结束聆听' },
              h('div', { className: 'dshva-orb' }),
              h('div', { className: 'dshva-sweep' }),
              h('div', { className: 'dshva-ripples' }, [0, 1, 2].map((i) => h('span', { key: i }))),
              h('div', { className: 'dshva-err-badge' }, '!'),
            ),
            h('div', { className: 'dshva-dots' }, [0, 1, 2].map((i) => h('i', { key: i }))),
            h('div', { className: 'dshva-status' }, statusText),
            h('button', { className: 'dshva-goto', onClick: () => { try { openSettingsSection?.() } catch {} } }, '前往设置'),
          )

      // —— 底部三键（对齐原型：白麦克风 / 浅灰静音 / 浅灰红×）
      const keys = h('div', { className: 'dshva-keys' },
        h('button', {
          className: 'dshva-key mic' + (inCall ? ' recording' : '') + ((muted || state === 'error') ? ' mic-disabled' : ''),
          onClick: onMic,
        },
          h('span', { className: 'ic-mic' }, IC.mic()),
          h('span', { className: 'ic-stop' }, IC.stop()),
          h('span', { className: 'lbl' }, inCall ? '停止' : '麦克风'),
        ),
        h('button', { className: 'dshva-key mute' + (muted ? ' muted-on' : ''), onClick: toggleMute },
          h('span', { className: 'ic-muted' }, IC.mute(false)),
          h('span', { className: 'ic-sound' }, IC.mute(true)),
          h('span', { className: 'lbl' }, muted ? '取消静音' : '静音'),
        ),
        h('button', { className: 'dshva-key end', onClick: hangup },
          IC.end(),
          h('span', { className: 'lbl' }, '挂断'),
        ),
      )

      // —— 情景抽屉（对齐原型：拖拽条 + 卡片 + 选中徽标）
      const sheet = h(React.Fragment, null,
        h('div', { className: 'dshva-mask' + (sheetOpen ? ' open' : ''), onClick: () => setSheetOpen(false) }),
        h('div', { className: 'dshva-sheet' + (sheetOpen ? ' open' : '') },
          h('div', { className: 'dshva-drag' }),
          h('div', { className: 'dshva-sheet-head' },
            h('div', { className: 't' }, '选择情景'),
            h('button', { className: 'cancel', onClick: () => setSheetOpen(false) }, '取消'),
          ),
          h('div', { className: 'dshva-sc-grid' },
            (cfg?.scenarios || []).map((sc) => h('button', {
              key: sc.id,
              className: 'dshva-sc-card' + (cfg.activeScenarioId === sc.id ? ' current' : ''),
              onClick: () => pickScenario(sc),
            },
              h('span', { className: 'dshva-sc-badge' }, IC.check()),
              h('div', { className: 'ico' }, sc.icon || '💬'),
              h('div', { className: 'nm' }, sc.name),
              h('div', { className: 'ds' }, sc.desc || ''),
            )),
          ),
        ),
      )

      return h('div', { className: 'dshva-panel' },
        h('div', { className: 'dshva-glow' }, h('i', { className: 'g1' }), h('i', { className: 'g2' }), h('i', { className: 'g3' })),
        top,
        menu,
        body,
        keys,
        h('div', { className: 'dshva-gen' }, '内容由 AI 生成'),
        endCard && EndTaskCard(endCard, () => setEndCard(null)),
        sheet,
      )
    }

    /** 结束处理卡片：展示场景的结束提示词与本次对话记录，可复制到剪贴板。 */
    function EndTaskCard(card, onClose) {
      const text = `${card.prompt}\n\n【本次对话记录】\n${card.transcript}`
      return h('div', {
        className: 'dshva-sheet open',
        style: { zIndex: 46 },
      },
        h('div', { className: 'dshva-sheet-head' },
          h('div', { className: 't' }, '通话结束 · 待办'),
          h('button', { className: 'cancel', onClick: onClose }, '关闭'),
        ),
        h('div', { className: 'dshva-field' },
          h('label', null, `结束提示词（场景：${card.scenarioName}）`),
          h('textarea', { className: 'dshva-text', readOnly: true, value: text }),
        ),
        h('div', { className: 'dshva-actions' },
          h('button', {
            className: 'dshva-btn primary',
            onClick: () => { try { navigator.clipboard.writeText(text) } catch {} },
          }, '复制到剪贴板'),
          h('span', { className: 'dshva-hint' }, '把这段内容粘到对话里，即可让助手执行结束任务。'),
        ),
      )
    }

    function menuItem(label, onClick, danger) {
      return h('div', { className: 'dshva-menu-item' + (danger ? ' danger' : ''), onClick }, label)
    }

    /** 打开「语音助手」设置 section 的入口（在 apply 中挂载；缺失时为空操作）。 */
    let openSettingsSection = null
    /** 关闭本语音面板所在右栏 tab（在 apply 中挂载；缺失时为空操作）。 */
    let closePanelSelf = null
    /** 取当前主会话区显示的会话 id（在 apply 中挂载；权威来源见下）。 */
    let getCurrentSessionId = () => ''

    // =========================================================================
    // [6] SettingsPage —— 设置页（API Key / 模型 / 场景管理）
    // -------------------------------------------------------------------------
    // 单一职责：编辑并保存配置。场景每个含：名称/图标/描述/引导语/开场白/
    // 系统提示词(systemPrompt)/结束提示词(endPrompt)。
    // =========================================================================
    function SettingsPage() {
      const [cfg, setCfg] = React.useState(null)
      const [dirty, setDirty] = React.useState(false)
      const [saved, setSaved] = React.useState(false)
      const [apiKey, setApiKey] = React.useState('')
      const [loadError, setLoadError] = React.useState('')

      /** 请求配置（带错误捕获）。 */
      const requestConfig = React.useCallback(() => {
        setLoadError('')
        rpc.send({ type: 'getConfig' }).then((ok) => {
          if (!ok) setLoadError('无法连接 Host（' + wsUrl() + '）。请点「重试」。')
        })
      }, [])

      React.useEffect(() => {
        const off = rpc.on((msg) => {
          if (msg.type === 'config') { setCfg(msg.data); setLoadError('') }
          if (msg.type === 'saved') { setSaved(true); setTimeout(() => setSaved(false), 1800) }
        })
        requestConfig()
        // 超时兜底：3 秒仍无配置则提示可重试
        const timer = setTimeout(() => {
          setLoadError((prev) => prev || '连接超时：Host 未返回配置。请点「重试」。')
        }, 3000)
        return () => { off(); clearTimeout(timer) }
      }, [requestConfig])

      if (!cfg) {
        return h('div', { className: 'dshva-root' },
          loadError
            ? h(React.Fragment, null,
                h('p', { className: 'dshva-hint', style: { color: 'var(--dsw-alias-state-error-primary,#ba2723)' } }, loadError),
                h('div', { className: 'dshva-actions' },
                  h('button', { className: 'dshva-btn primary', onClick: requestConfig }, '重试'),
                ),
              )
            : h('p', { className: 'dshva-hint' }, '加载配置中…'),
        )
      }

      function patch(field, value) {
        setCfg((c) => ({ ...c, [field]: value }))
        setDirty(true)
      }
      function save() {
        const p = {
          workspace: cfg.workspace, region: cfg.region, model: cfg.model, voice: cfg.voice,
          scenarios: cfg.scenarios, activeScenarioId: cfg.activeScenarioId,
        }
        if (apiKey) p.apiKey = apiKey
        rpc.send({ type: 'saveConfig', patch: p })
        setApiKey('')
        setDirty(false)
      }
      function addScenario() {
        const id = 'sc' + Date.now()
        const next = [...cfg.scenarios, { id, icon: '💬', name: '新场景', desc: '', hint: '', opener: '', systemPrompt: '', endPrompt: '' }]
        patch('scenarios', next)
      }
      function updateScenario(idx, field, value) {
        const next = cfg.scenarios.map((s, i) => (i === idx ? { ...s, [field]: value } : s))
        patch('scenarios', next)
      }
      function removeScenario(idx) {
        patch('scenarios', cfg.scenarios.filter((_, i) => i !== idx))
      }

      const keyStatus = cfg.hasKey
        ? h('span', { className: 'dshva-hint', style: { color: 'var(--dsw-alias-state-success-primary,#3fa37a)' } }, '✓ 已配置 Key')
        : h('span', { className: 'dshva-hint' }, '尚未配置 Key')

      return h('div', { className: 'dshva-root' },
        // 连接配置
        h('div', { className: 'dshva-card' },
          h('h3', null, '连接配置（阿里云百炼 Qwen-Omni-Realtime）'),
          h('div', { className: 'dshva-field' },
            h('label', null, 'API Key（DashScope，仅存 Host，不下发浏览器）  ', keyStatus),
            h('input', { className: 'dshva-input', type: 'password', placeholder: cfg.hasKey ? '已配置，留空则不修改' : 'sk-...', value: apiKey, onChange: (e) => { setApiKey(e.target.value); setDirty(true) } }),
          ),
          h('div', { className: 'dshva-row2' },
            h('div', { className: 'dshva-field' },
              h('label', null, '业务空间 ID（可选）'),
              h('input', { className: 'dshva-input', placeholder: 'WorkspaceId', value: cfg.workspace || '', onChange: (e) => patch('workspace', e.target.value) }),
            ),
            h('div', { className: 'dshva-field' },
              h('label', null, '地域'),
              h('select', { className: 'dshva-select', value: cfg.region || 'cn', onChange: (e) => patch('region', e.target.value) },
                h('option', { value: 'cn' }, '华北2（北京）'),
                h('option', { value: 'intl' }, '新加坡'),
              ),
            ),
          ),
          h('div', { className: 'dshva-row2' },
            h('div', { className: 'dshva-field' },
              h('label', null, '模型'),
              h('input', { className: 'dshva-input', value: cfg.model || '', onChange: (e) => patch('model', e.target.value), placeholder: 'qwen3.5-omni-plus-realtime' }),
            ),
            h('div', { className: 'dshva-field' },
              h('label', null, '音色'),
              h('input', { className: 'dshva-input', value: cfg.voice || '', onChange: (e) => patch('voice', e.target.value), placeholder: 'Ethan' }),
            ),
          ),
        ),

        // 场景管理
        h('div', { className: 'dshva-card' },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
            h('h3', null, '场景（每个场景可设系统提示词与结束提示词）'),
            h('button', { className: 'dshva-btn', onClick: addScenario }, '＋ 新增场景'),
          ),
          (cfg.scenarios || []).map((sc, idx) => h('div', { className: 'dshva-sc-edit', key: sc.id },
            h('div', { className: 'dshva-row2' },
              h('div', { className: 'dshva-field' },
                h('label', null, '名称'),
                h('input', { className: 'dshva-input', value: sc.name, onChange: (e) => updateScenario(idx, 'name', e.target.value) }),
              ),
              h('div', { className: 'dshva-field' },
                h('label', null, '图标（emoji）'),
                h('input', { className: 'dshva-input', value: sc.icon || '', onChange: (e) => updateScenario(idx, 'icon', e.target.value) }),
              ),
            ),
            h('div', { className: 'dshva-field' },
              h('label', null, '描述'),
              h('input', { className: 'dshva-input', value: sc.desc || '', onChange: (e) => updateScenario(idx, 'desc', e.target.value) }),
            ),
            h('div', { className: 'dshva-field' },
              h('label', null, '引导语 / 开场白'),
              h('input', { className: 'dshva-input', value: sc.hint || '', onChange: (e) => updateScenario(idx, 'hint', e.target.value), placeholder: '引导语（待机提示）' }),
              h('input', { className: 'dshva-input', style: { marginTop: 6 }, value: sc.opener || '', onChange: (e) => updateScenario(idx, 'opener', e.target.value), placeholder: '开场白（进入场景时 AI 先说）' }),
            ),
            h('div', { className: 'dshva-field' },
              h('label', null, '系统提示词（作为模型的 instructions，影响说话风格/角色）'),
              h('textarea', { className: 'dshva-text', value: sc.systemPrompt || '', onChange: (e) => updateScenario(idx, 'systemPrompt', e.target.value), placeholder: '例如：你是一位资深面试官……' }),
            ),
            h('div', { className: 'dshva-field' },
              h('label', null, '结束提示词（挂断后要做什么）'),
              h('textarea', { className: 'dshva-text', value: sc.endPrompt || '', onChange: (e) => updateScenario(idx, 'endPrompt', e.target.value), placeholder: '例如：总结本次通话要点、待办……' }),
            ),
            // 能力开关：问题同步主会话
            h('div', { className: 'dshva-row2', style: { alignItems: 'center' } },
              h('label', { style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, cursor: 'pointer' } },
                h('input', { type: 'checkbox', checked: sc.referenceAnswer === true, onChange: (e) => updateScenario(idx, 'referenceAnswer', e.target.checked) }),
                '问题同步主会话',
              ),
            ),
            h('div', { className: 'dshva-actions' },
              h('button', { className: 'dshva-btn danger', onClick: () => removeScenario(idx) }, '删除场景'),
            ),
          )),
        ),

        h('div', { className: 'dshva-actions', style: { borderTop: '1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.06))', paddingTop: 12 } },
          h('button', { className: 'dshva-btn primary', disabled: !dirty, onClick: save }, '保存'),
          saved && h('span', { className: 'dshva-saved' }, '✓ 已保存'),
          !saved && dirty && h('span', { className: 'dshva-hint' }, '有未保存的修改'),
        ),
      )
    }

    // =========================================================================
    // [7] 图标：设置导航图标 + composer 电话图标
    // =========================================================================
    function NavIcon({ size }) {
      const px = size || 18
      return h('span', { style: { display: 'inline-flex', width: px, height: px, color: 'currentColor' } }, IC.phone())
    }
    function ComposerIcon() {
      return IC.phone()
    }

    // =========================================================================
    // [8] apply —— 接线
    // -------------------------------------------------------------------------
    // - 设置左侧菜单：settings.section + icon
    // - 右侧栏 tab 类型：sidebarRightTabs.register + sidebar.right.pane.tab body
    // - composer 工具条电话图标：conversation.composer.dock → 打开右栏 tab
    // =========================================================================
    return {
      inject: ['slots'],
      apply(ctx) {
        ensureStyles(ctx)

        // —— 设置左侧菜单 ——
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: SECTION_ID, order: 100, label: () => '语音助手',
        }, SettingsPage))
        ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon', id: SECTION_ID, order: 100,
        }, NavIcon))

        // —— 右侧栏 tab 类型 + body ——
        // 用 ctx.inject 可选依赖 sidebarRightTabs/sidebarRight：缺失时不激活但不报错。
        ctx.inject(['sidebarRightTabs', 'sidebarRight'], (scope) => {
          scope.effect(() => {
            const offTabs = scope.sidebarRightTabs.register({
              id: TAB_ID,
              kind: TAB_KIND,
              title: () => '语音通话',
              keepMounted: false,
            })
            return () => offTabs()
          }, 'voice-assistant: sidebar tab type')
          // 挂载“取当前会话 id”的实现（noteboard 同款权威来源）
          scope.effect(() => {
            getCurrentSessionId = () => {
              try {
                const uiSession = scope.get('uiSession')
                const id = uiSession?.adapter?.current?.getSnapshot?.()?.key
                if (id) return id
                const sessions = scope.get('sessions')
                return sessions?.list?.getSnapshot?.()?.current || ''
              } catch {
                return ''
              }
            }
            return () => { getCurrentSessionId = () => '' }
          }, 'voice-assistant: current session id')
          // 挂载“关闭本语音面板”的实现：关闭当前可见的语音 tab
          scope.effect(() => {
            closePanelSelf = () => {
              try {
                const active = scope.sidebarRight.active()
                if (active && active.kind === TAB_KIND && active.id) {
                  scope.sidebarRight.close(active.id)
                }
              } catch {
                /* 关闭失败忽略 */
              }
            }
            return () => { closePanelSelf = null }
          }, 'voice-assistant: close self')
        })
        ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab', key: TAB_ID,
        }, CallPanel))

        // —— 会话标题栏右侧工具区的电话图标（红框位置）——
        // 目标是 header 右侧那一排小工具图标（utilities，右对齐、升序）。
        // 点击打开右栏「语音通话」tab。条目无需 owner 值，是个普通组件。
        ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities', id: 'voice-assistant-call', order: 5,
        }, function HeaderCallButton() {
          return h('button', {
            className: 'dshva-header-btn',
            title: '双工语音助手',
            onClick: () => {
              const sr = ctx.get('sidebarRight')
              if (!sr) return
              try {
                sr.openTab(TAB_KIND)
              } catch (e) {
                // tab 类型尚未注册（极少见）时忽略，避免抛错
              }
            },
          }, ComposerIcon())
        }))
      },
    }
  },
})
