/**
 * DSH 双工语音助手 — Host 半（Node）。
 * =============================================================================
 * 职责：在 DSH 的 HTTP 服务上挂一个 WebSocket 端点，作为「浏览器 ↔ 阿里云
 * 百炼 Qwen-Omni-Realtime」的桥接，并持有 API Key（绝不下发浏览器）。
 *
 * 组装关系（每个模块单一职责）：
 *   src/host/config-store.js  —— 配置读写（Key / 场景 / 模型）
 *   src/host/ali-realtime.js  —— 与阿里实时语音会话通信
 *   src/host/ws-route.js      —— WebSocket 端点与消息编排
 *
 * 该插件依赖 DSH 的 webServer 服务；没有它时插件保持不激活（不报错）。
 */
import { registerVoiceWsRoute } from './src/host/ws-route.js'

/** 需要 webServer 服务才能提供 WebSocket 端点。 */
export const inject = ['webServer']

/**
 * 插件激活入口。
 * @param {import('@deepseek-ai/cordis').Context} ctx 插件上下文
 */
export function apply(ctx) {
  ctx.effect(() => {
    const dispose = registerVoiceWsRoute(ctx)
    return () => dispose()
  }, 'voice-assistant: websocket route')
}
