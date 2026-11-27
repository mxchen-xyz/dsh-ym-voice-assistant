/**
 * 意图识别（单一职责）：判断用户这句话是否需要“查会话 / 用工具”，还是普通闲聊。
 * ---------------------------------------------------------------------------
 * 用 DSH 的 llm 服务跑一次极短的小模型分类（复用当前会话的模型，
 * 无需额外配置），返回 'lookup'（需要查：时间/文件/项目/事实/操作）或 'chat'。
 * 供语音桥接决定：lookup → 交给会话 agent 执行后回灌；chat → 语音模型自己答。
 *
 * 用 try/catch 兜底：分类失败一律当 'chat'（不让语音卡住）。
 */

/** 分类提示词：只让它输出一个词。 */
const SYSTEM = '你是一个意图分类器。判断用户这句话是否需要用工具/查询来获取真实信息后再回答。只输出一个词：lookup 或 chat。'
const GUIDANCE =
  '规则：\n' +
  '- lookup：涉及当前时间/日期、当前项目或工作区/文件内容、具体数据、实时或外部信息、需要执行操作（读文件/写文件/查代码/搜索）等，你无法凭空确知、必须查询才能准确回答的。\n' +
  '- chat：闲聊、情感陪伴、常识性/客套/无需查证即可回答的。\n' +
  '只输出 lookup 或 chat。'

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} agent 当前会话 agent（取其 provider/model）
 * @param {string} text 用户这句话
 * @returns {Promise<'lookup'|'chat'>}
 */
export async function classifyIntent(ctx, agent, text) {
  const q = (text || '').trim()
  if (!q) return 'chat'

  // 1) 关键词预判：命中“操作/查询”信号词直接判 lookup，最稳、省一次模型调用。
  //    （中文语音常被切成多短句，单句靠小模型容易漏判，关键词兜底很重要。）
  if (hasActionKeyword(q)) return 'lookup'

  // 2) 否则用小模型分类
  const llm = ctx.get('llm')
  if (!llm || typeof llm.stream !== 'function') return 'chat'
  const provider = agent?.options?.provider
  const model = agent?.options?.model
  if (!provider || !model) return 'chat'

  // 手造 user message（避免 import dsh-llm 的 createUserMessage）
  const userMessage = {
    id: cryptoRandomId(),
    role: 'user',
    content: [{ type: 'text', text: q + '\n\n' + GUIDANCE }],
    source: { kind: 'plugin:dsh-voice-assistant' },
  }

  let out = ''
  try {
    for await (const chunk of llm.stream({
      provider,
      model,
      system: SYSTEM + '\n\n' + GUIDANCE,
      messages: [userMessage],
      maxTokens: 8,
      signal: AbortSignal.timeout(8000),
    })) {
      if (chunk && chunk.type === 'text-delta' && chunk.text) out += chunk.text
    }
  } catch {
    return 'chat'
  }
  const v = out.toLowerCase()
  if (v.includes('lookup')) return 'lookup'
  return 'chat'
}

/** 生成一个 uuid（Node 环境）。 */
function cryptoRandomId() {
  try {
    return globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2)
  } catch {
    return Math.random().toString(36).slice(2)
  }
}

/** 操作/查询信号词：命中即判 lookup（不依赖小模型，防漏判）。 */
const ACTION_KEYWORDS = [
  // 文件/写操作
  '写入', '写进', '写个', '写一个', '写份', '创建', '新建', '生成', '保存', '建立一个', '做个文件', '存成', '存为', '改成', '修改', '删除',
  '文件', '目录', '文件夹', '路径',
  // 查询/读取
  '列出', '列一下', '列一列', '查看', '看一下', '查看一下', '读取', '读一下', '打开', '搜索', '搜一下', '查一下', '查询', '查找', '找一下', '找找',
  // 事实/时间/天气/项目
  '几点', '时间', '日期', '今天', '明天', '昨天', '天气', '气温', '现在多少', '当前', '项目', '代码', '仓库', '工作区',
  // 总结/翻译/操作
  '总结', '整理', '统计', '翻译', '执行', '运行', '运行一下',
]

/**
 * 是否含操作/查询信号词。
 * @param {string} text
 * @returns {boolean}
 */
function hasActionKeyword(text) {
  const t = text || ''
  for (const kw of ACTION_KEYWORDS) {
    if (t.includes(kw)) return true
  }
  return false
}
