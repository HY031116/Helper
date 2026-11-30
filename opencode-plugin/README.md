# OpenCode 插件：连接 work-helper

把 OpenCode 与工作台助手（work-helper）的 MCP 连接从手写的 `opencode.json` 配置迁到插件里。插件加载时自动发现路径，通过 OpenCode V2 的 `ctx.mcp.transform` 注册 `work-helper` MCP 服务。

## 工作方式

- 使用 work-helper 自带的零依赖 `src/mcp/stdio-proxy.js`。
- 自动发现：
  - 仓库根目录：默认取插件目录的上一级（即本仓库根目录）；
  - Node 运行时：`C:\Program Files\nodejs\node.exe` 等常见位置；
  - 数据目录：`%APPDATA%\work-helper\data`，其次仓库内 `.work-helper-data` / `data`。
- 同时注册一个 `/helper-status` 命令，用于检查 MCP 是否连通以及插件发现的路径。

## 启用

在 OpenCode 全局配置 `~/.config/opencode/opencode.json` 中加入：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "C:\\Users\\Administrator\\Desktop\\Helper\\work-helper\\opencode-plugin",
      "options": {}
    }
  ]
}
```

原有手写的 `mcp.servers.work-helper` 配置应删除，避免与插件注册重复。

可选 `options`（一般不需要）：

```jsonc
{
  "package": "C:\\Users\\Administrator\\Desktop\\Helper\\work-helper\\opencode-plugin",
  "options": {
    "repoDir": "D:\\path\\to\\work-helper",
    "node": "C:\\Program Files\\nodejs\\node.exe",
    "dataDir": "C:\\Users\\me\\AppData\\Roaming\\work-helper\\data"
  }
}
```

也可用环境变量 `WORK_HELPER_DIR`、`WORK_HELPER_NODE`、`WORK_HELPER_DATA_DIR` 覆盖。

## 前置条件

1. 启动工作台助手，在「设置 → 助手 → MCP 服务」打开开关，状态显示「运行中」。
2. 代理每个请求都会重新发现端点；应用重启后无需重启 OpenCode。

## 验证

```sh
opencode plugin list
```

在会话里执行 `/helper-status`，或直接让 agent 用 `workhelper_stats` 读一次数据。

## 禁用

从 `plugins` 中移除该条目，或在数组里加 `"-opencode-work-helper"`。如需恢复手写配置，重新把 `work-helper` 加回 `mcp.servers`。
