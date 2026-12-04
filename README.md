# 工作台助手 WorkHelper

> **已归档，不再维护。** 作者本人已不再使用，日常待办与记录用飞书多维表格即可满足需求；如你也在寻找轻量方案，建议优先考虑现成的在线表格工具。仓库与已发布版本保留作技术参考，不再接受功能开发、缺陷修复或问题处理。

> 陪你干活的桌宠 —— 说句话把活记成待办，干完自动成为工作记录。

本地优先的个人桌面 AI 助手（Electron 桌宠形态）。主线是 **记 → 排 → 做 → 收**：自然语言记待办，AI 帮你排，完成后自动沉淀为工作记录，日报/周报一键生成。

## 功能

- **四个视图**：今天 / 清单 / 记录 / 设置。回收站在设置页，备忘录捕获箱在清单页。
- **自然语言管理**：本地规则引擎 + 可选真实大模型；歧义追问、危险操作确认、可撤销。
- **工作记录**：开始/完成任务自动写时间线快照，支持按日手动补充，生成日报与周报。
- **桌宠与系统集成**：常驻桌宠窗口、托盘、全局快捷键、开机自启、通知、提醒与重复任务。
- **安全网**：回收站、撤销、确认、原子写入、本地优先数据。
- **MCP 服务（默认关闭）**：可把待办/备忘录/日计划/报告开放给本机其他 AI agent，仅监听 127.0.0.1、Bearer token 鉴权。
- **自动更新（默认关闭）**：设置 → 关于与反馈中可开启启动检查；发现新版本后由你确认下载安装，校验 SHA256 后只替换程序文件，不改动数据目录。

已裁剪的能力不计划按旧契约恢复：看板、日历、统计仪表盘、手动批量多选 UI、子任务/项目/工时界面、独立 task-agent 窗口、daily-copilot、workflow-planner 等。

## 下载与运行

从 [Releases](https://github.com/HY031116/Helper/releases) 下载最新版（当前 `v0.4.0`）的 `WorkHelper-*.win-x64.zip`。
**完整解压到新文件夹后再运行 `WorkHelper.exe`**，不要在 ZIP 内直接运行。可用 `SHA256SUMS.txt` 校验。Windows x64 便携包，无安装器、未提供代码签名。

数据目录为 `%APPDATA%/work-helper/data`，替换程序文件不会迁移或删除现有数据。

## 本地开发

```powershell
npm install
npm run dev       # 开发模式启动
npm test          # 完整测试
```

提交前的静态检查：

```powershell
node --check src/main.js
node --check src/main/store.js
node --check src/main/ai.js
node --check src/preload.js
node --check src/renderer/js/app.js
git diff --check
```

若 `node` 不在 PATH，请先定位本机 Node.js 运行时，不要因此跳过测试。

## 目录结构

| 路径 | 说明 |
| --- | --- |
| `src/main.js` | Electron 主进程、窗口、托盘、提醒、快捷键、IPC |
| `src/main/store.js` | 本地 JSON 数据、任务领域逻辑、备份与导出、原子写入 |
| `src/main/ai.js` | 规则解析、AI 意图执行、真实模型接入与安全边界 |
| `src/preload.js` | 最小 IPC 桥接层（`window.api`） |
| `src/renderer/` | 主工作台界面与交互 |
| `src/renderer/pet/` | 桌宠窗口与资源 |
| `src/mcp/` | MCP 协议、HTTP 传输、stdio 代理、端点发现 |
| `tests/` | Node 内置测试：AI/数据层、界面、MCP 等 |

技术栈：Electron 33、CommonJS、原生 HTML/CSS/JavaScript、Node.js 内置测试框架。渲染进程不得直接访问 Node/文件系统，保持 `contextIsolation: true` 与 `nodeIntegration: false`。

## 文档

- [产品需求与数据契约](docs/PRD.md)
- [轻量化验收记录](docs/lightweight-validation.md)
- [MCP 服务使用说明](MCP_GUIDE.md)
- [版本说明](docs/release-0.4.0.md) · [0.3.4](docs/release-0.3.4.md) · [0.3.3](docs/release-0.3.3.md) · [0.3.2](docs/release-0.3.2.md) · [0.3.1](docs/release-0.3.1.md) · [0.3.0](docs/release-0.3.0.md)
- [开发者/AI 代理协作约定](AGENTS.md) · [评估器说明](AGENT_EVALUATION.md)

## 反馈

设置 → **关于与反馈** 提供四个入口：打开 GitHub 反馈页面、复制反馈链接、复制诊断信息、保存诊断文件。反馈**不会自动发送**，由你决定何时、在哪里提交。

诊断信息只包含版本、系统、运行时、设置开关和数据数量，**不含**待办标题、备忘录内容、模型密钥、MCP token 或数据文件路径。复制失败时会展开预览，方便手动选择。

## 隐私

任务、备注与对话内容默认只存本机，不发送到任何外部服务；只有你显式启用真实模型时才会调用外部模型。MCP 默认关闭；开启后内容会经你连接的客户端 agent 离开本机，请只连接信任的客户端。不要把 `mcp-endpoint.json`、`mcp-secret.json` 提交到仓库。

## 许可证

[MIT](LICENSE)
