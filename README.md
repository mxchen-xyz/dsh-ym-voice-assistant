# 幽梦语音助手 · dsh-ym-voice-assistant

> 为 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 打造的**双工语音通话**插件：在右侧栏打开一个"打电话"式的语音面板，接入**阿里云百炼 Qwen-Omni-Realtime** 实时语音，边听边说、可打断；支持**场景/系统提示词**、**面试模拟**（自动读简历/JD、出评分报告）。

![icon](icon.svg)

## 效果预览

| 语音通话面板（好友闲聊） | 切换场景（英语陪练） |
|---|---|
| ![chat](screenshots/01-panel-chat.png) | ![english](screenshots/02-panel-english.png) |

| 面试模拟（自动读简历/JD 并追问） | 问题同步主会话（出参考答案） |
|---|---|
| ![interview](screenshots/03-panel-interview.png) | ![sync](screenshots/04-sync-to-session.png) |

## 特性

- 🎙️ **右侧栏语音通话面板**：点输入区上方的电话图标即打开，光环/对话流/三键（麦克风·静音·挂断），浅深色自适应。
- ☎️ **阿里 Qwen-Omni 实时双工语音**：WebSocket 实时对话、VAD 自动断句、可语音打断。
- 🎭 **场景（Scenario）**：每个场景可设**系统提示词**（角色/语气）与**结束提示词**（挂断后要做什么）。
- 🧑‍💼 **面试模拟**：切到面试场景，面试官会主动读当前目录的**简历/JD**（按文件名自动识别）、按岗位追问；挂断后自动生成**面试报告**（问答记录、参考答案、评分、待补强）。
- 💬 **问题同步主会话**：面试官提问时，把问题同步到当前 DSH 会话，让助手给出参考答案，方便你练口语。
- 🔒 **API Key 只存本机**：Key 保存在 DSH 的 Host 端配置文件，不下发浏览器。

## 安装

> ⚠️ 本插件**暂未发布到 npm**，请用 **Git 地址**安装（下方方式一）。

需要先装好 DSH（DeepSeek Harness）。

**方式一：从 Git 地址安装（推荐，唯一正式方式）**
1. 打开 DSH → 侧边栏 **插件（Plugins）** → **已安装** 标签；
2. 点 **添加插件（Add plugin）**；
3. 在输入框填本仓库 Git 地址：
   ```
   https://github.com/mxchen-xyz/dsh-ym-voice-assistant
   ```
   点「安装」；
4. 启用插件，必要时重启 DSH。

> DSH 的「添加插件」支持：npm 包名(+版本)、**Git 地址**、tarball、本地目录。本仓库根目录即插件包，填上述 Git 地址即可。（若提示「无法访问 GitHub」，在安装源里切换「中国大陆镜像源」或换用方式二。）

**方式二：本地目录（开发者 / 离线）**
`git clone` 本仓库后，在「添加插件」里填本地目录绝对路径；或让 DSH 助手用 `install_bundle` 安装该目录。

> 安装后：设置 → 左侧「幽梦语音助手」可配置；聊天输入区上方出现电话图标。

## 配置

1. 打开 **设置 → 幽梦语音助手**；
2. 填入 **阿里云百炼 DashScope API Key**（在[百炼控制台](https://bailian.console.aliyun.com/)获取），并按需填写业务空间 ID / 地域 / 模型（默认 `qwen3.5-omni-plus-realtime`）/ 音色；
3. 在场景列表里按需编辑每个场景的系统提示词、结束提示词，或开启/关闭「问题同步主会话」。

## 使用

1. 在会话里点输入区上方的**电话图标** → 右侧栏打开语音面板；
2. 点**麦克风**开始说话；助手以语音回复，可随时打断；
3. 顶部「选择情景」切换场景；
4. **挂断**：结束通话；若场景配置了结束提示词，会把本次通话记录写成文件交给会话助手处理（面试场景会生成面试报告文件）。

### 面试模拟
1. 在项目目录放好**简历**（文件名含 `简历`/`resume`/`cv`）和**岗位 JD**（文件名含 `JD`/`岗位`/`招聘`）；
2. 场景选「面试模拟」，点麦克风开始——面试官会主动读简历、按岗位提问；
3. 挂断后工作目录生成 `面试报告-<时间>.md`（问答、参考答案、评分、待补强）。

## 常见问题

- **没有声音？** 浏览器需允许自动播放/音频；点一次麦克风（用户手势）后再试。
- **识别不准？** 语音识别依赖阿里实时模型，安静环境更佳。
- **API Key 存哪里？** 存在 DSH Host 端 `$DSH_HOME/voice-assistant/config.json`，不下发浏览器。
- **改了代码不生效？** Host 代码需**重启 DSH** 才加载新版本。

## 目录结构

```
voice-assistant-plugin/
├── package.json          # 插件清单（bundle + client 声明、依赖 ws）
├── cordis.patch.yml      # 装载补丁
├── index.js              # Host 入口
├── client.js             # 浏览器端 UI（面板/设置页/场景）
├── src/host/             # Host 逻辑：ali-realtime / ws-route / run-in-subagent / config-store ...
├── locale/               # 中英文案与 meta
├── docs/DETAIL.md        # 插件详情
└── icon.svg
```

## 免责声明

- 语音识别与合成由阿里云百炼提供，请遵守其服务条款；API 产生的费用由你自己的账号承担。
- 本项目与 DeepSeek / 阿里云无隶属关系。

## License

MIT
