/**
 * Host 侧配置存储（单一职责：只负责 Voice Assistant 配置的读写）。
 * ---------------------------------------------------------------------------
 * 配置保存在 DSH home 下的一个 JSON 文件里：
 *   <DSH_HOME>/voice-assistant/config.json
 * 结构：
 *   {
 *     apiKey:    string,          // 阿里云百炼 DashScope API Key（仅存 Host，不下发浏览器）
 *     workspace: string,          // 业务空间 ID（可选；新版域名需要）
 *     region:    'cn' | 'intl',   // 地域
 *     model:     string,          // Qwen-Omni-Realtime 模型名
 *     voice:     string,          // 音色
 *     scenarios: Scenario[],      // 场景列表（每个含系统提示词 + 结束提示词）
 *     activeScenarioId: string,   // 上次选中的场景
 *   }
 *
 * 设计要点：
 *   - API Key 只存在 Host 文件里；下发给浏览器时**始终脱敏**（hasKey 布尔），
 *     避免密钥进入前端/日志。
 *   - 读写做原子写（先写临时文件再改名），避免半截文件损坏。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** 配置目录：优先 DSH_HOME，其次用户主目录下的 .dsh。 */
function resolveConfigDir() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'voice-assistant')
}

/** 配置文件绝对路径。 */
function resolveConfigFile() {
  return path.join(resolveConfigDir(), 'config.json')
}

/** 内置默认场景（首次使用时提供，用户可改可删）。 */
export const DEFAULT_SCENARIOS = [
  {
    id: 'chat',
    icon: '💬',
    name: '好友闲聊',
    desc: '轻松日常，像朋友一样',
    hint: '想聊点啥？',
    opener: '嘿，今天过得怎么样？',
    systemPrompt: '你是一个轻松友好的朋友，用口语、简短、自然的方式聊天，不要长篇大论。',
    endPrompt: '把这次通话里用户提到的待办或要点，用三两句话总结出来。',
  },
  {
    id: 'eng',
    icon: '🌐',
    name: '英语陪练',
    desc: '口语对话，随说随纠',
    hint: '开始用英语和我对话吧',
    opener: "Hi! I'm so happy to chat with you! How are you?",
    systemPrompt: 'You are a friendly English speaking partner. Keep the conversation in English, be encouraging, and gently correct obvious mistakes.',
    endPrompt: '总结这次英语练习：列出用户的主要语法/用词问题，并给出改进建议。',
  },
  {
    id: 'intv',
    icon: '🎯',
    name: '面试模拟',
    desc: '追问式面试，结束出报告与评分',
    hint: '准备好了就开始自我介绍吧',
    opener: '你好，我是今天的面试官，我们先从自我介绍开始吧。',
    systemPrompt:
      '你是一位资深面试官，针对用户岗位进行追问式面试，问题简洁，适时给出反馈。\n' +
      '【主动开场】通话开始后，你先主动、简短地打个招呼并进入面试（不要等候选人先说）。' +
      '开始时可先用可用工具查看当前目录中是否有简历（文件名含“简历/resume/cv”）或岗位 JD（文件名含“JD/岗位/职位/招聘”）相关文档，' +
      '读取并据此了解候选人背景与岗位要求，再围绕其经历提问；若没有这些文档，就先简短问候并询问候选人的岗位与背景。\n' +
      '【交流风格】不要复述或总结候选人的回答——听到回答后，最多用一句话点评，随即直接追问细节或进入下一个问题。不要长篇夸赞、不要复述原话。一次只问一个问题，语气专业、干脆。',
    endPrompt:
      '本次面试模拟已结束。请先读取保存在当前工作目录的本次“语音通话记录”文件，了解面试全过程，然后生成一份结构化的面试报告（Markdown）并写入当前工作目录的文件（文件名如“面试报告-<时间>.md”），报告包含：\n' +
      '1）面试问答记录（问题与候选人回答）；\n' +
      '2）每个问题的参考答案要点；\n' +
      '3）综合评分（100 分制，含专业知识/表达逻辑/项目深度/沟通态度分项及理由）；\n' +
      '4）候选人的优势与待补强项，并给出 3-5 条具体的学习建议。\n' +
      '完成后用三两句话向用户口头汇报总分与主要待补强方向。',
    // 参考作答：面试官提问时，同步让会话 agent 给出参考答案
    referenceAnswer: true,
  },
]

/** 完整默认配置。 */
export function defaultConfig() {
  return {
    apiKey: '',
    workspace: '',
    region: 'cn',
    model: 'qwen3.5-omni-plus-realtime',
    voice: 'Ethan',
    scenarios: DEFAULT_SCENARIOS.map((s) => ({ ...s })),
    activeScenarioId: 'chat',
  }
}

/** 读配置；文件不存在/损坏时返回默认配置。 */
export function loadConfig() {
  try {
    const raw = fs.readFileSync(resolveConfigFile(), 'utf8')
    const parsed = JSON.parse(raw)
    const base = defaultConfig()
    let scenarios = Array.isArray(parsed.scenarios) ? parsed.scenarios : base.scenarios
    scenarios = migrateScenarios(scenarios, base.scenarios)
    return { ...base, ...parsed, scenarios }
  } catch {
    return defaultConfig()
  }
}

/**
 * 场景迁移：把旧版面试场景升级为“提示词驱动”版（自动读简历/JD、结束出报告）。
 * 旧 `intv` 场景的 systemPrompt 不含“简历”时，用新的默认提示词替换其
 * systemPrompt / endPrompt / opener / desc（保留 id，可被用户后续再改）。
 * @param {Array} scenarios 读到的场景
 * @param {Array} defaults 默认场景
 * @returns {Array}
 */
function migrateScenarios(scenarios, defaults) {
  const defIntv = defaults.find((s) => s.id === 'intv')
  if (!defIntv) return scenarios
  return scenarios.map((s) => {
    if (s && s.id === 'intv') {
      const sp = typeof s.systemPrompt === 'string' ? s.systemPrompt : ''
      // 旧面试提示词（不含“简历”）→ 升级为新提示词版
      if (!sp.includes('主动开场')) {
        return {
          ...s,
          desc: defIntv.desc,
          opener: defIntv.opener,
          systemPrompt: defIntv.systemPrompt,
          endPrompt: defIntv.endPrompt,
          referenceAnswer: s.referenceAnswer !== undefined ? s.referenceAnswer : true,
          interviewMode: undefined,
        }
      }
    }
    return s
  })
}

/** 原子写配置；返回是否成功。 */
export function saveConfig(config) {
  try {
    const dir = resolveConfigDir()
    fs.mkdirSync(dir, { recursive: true })
    const file = resolveConfigFile()
    const tmp = file + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(config, null, 2), 'utf8')
    fs.renameSync(tmp, file)
    return true
  } catch (e) {
    return false
  }
}

/**
 * 产生「可下发浏览器」的安全视图：抹掉 apiKey 明文，只留 hasKey。
 * @param {object} config 完整配置
 */
export function toPublicConfig(config) {
  const { apiKey, ...rest } = config
  return { ...rest, hasKey: typeof apiKey === 'string' && apiKey.length > 0 }
}

/** 合并补丁并保存；apiKey 为空串表示「不修改」以免误清空。 */
export function patchConfig(patch) {
  const cur = loadConfig()
  const next = { ...cur }
  if (typeof patch.apiKey === 'string' && patch.apiKey.length > 0) next.apiKey = patch.apiKey
  if (typeof patch.clearKey === 'boolean' && patch.clearKey) next.apiKey = ''
  for (const k of ['workspace', 'region', 'model', 'voice', 'activeScenarioId']) {
    if (patch[k] !== undefined) next[k] = patch[k]
  }
  if (Array.isArray(patch.scenarios)) next.scenarios = patch.scenarios
  saveConfig(next)
  return next
}
