/**
 * OpenCode V2 plugin: 把「连接 work-helper」做成插件。
 *
 * 替代在 opencode.json 里手写 mcp.servers.work-helper：
 * 插件加载时自动发现 work-helper 仓库、Node 运行时和数据目录，
 * 然后通过 ctx.mcp.transform 注册 stdio 代理。
 *
 * 可用选项（在 opencode.json 的 plugins 条目里传 options）：
 *   repoDir   work-helper 仓库根目录，默认取插件目录的上一级
 *   node      node.exe 路径，默认自动探测
 *   dataDir   工作台助手数据目录，默认自动探测
 */
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { fileURLToPath } from "node:url"

const SERVER_NAME = "work-helper"
const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url))

function resolvePath(value) {
  return value ? path.resolve(value) : undefined
}

function firstExisting(candidates) {
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate
  }
  return undefined
}

function discoverRepoDir(ctx) {
  return (
    firstExisting([
      resolvePath(ctx.options?.repoDir),
      resolvePath(process.env.WORK_HELPER_DIR),
      path.resolve(PLUGIN_DIR, ".."),
    ]) ?? path.resolve(PLUGIN_DIR, "..")
  )
}

function discoverNodeBin(ctx) {
  return (
    firstExisting([
      resolvePath(ctx.options?.node),
      resolvePath(process.env.WORK_HELPER_NODE),
      "C:\\Program Files\\nodejs\\node.exe",
      "C:\\Program Files (x86)\\nodejs\\node.exe",
    ]) ?? process.execPath
  )
}

function discoverDataDir(ctx, repoDir) {
  return (
    firstExisting([
      resolvePath(ctx.options?.dataDir),
      resolvePath(process.env.WORK_HELPER_DATA_DIR),
      resolvePath(path.join(os.homedir(), "AppData", "Roaming", "work-helper", "data")),
      path.join(repoDir, ".work-helper-data"),
      path.join(repoDir, "data"),
    ]) ?? path.join(os.homedir(), "AppData", "Roaming", "work-helper", "data")
  )
}

export default {
  id: "opencode-work-helper",
  async setup(ctx) {
    const repoDir = discoverRepoDir(ctx)
    const proxy = path.join(repoDir, "src", "mcp", "stdio-proxy.js")
    const nodeBin = discoverNodeBin(ctx)
    const dataDir = discoverDataDir(ctx, repoDir)

    if (!fs.existsSync(proxy)) {
      throw new Error(
        `[opencode-work-helper] 找不到 stdio 代理：${proxy}。请通过插件选项 repoDir 指定 work-helper 仓库根目录。`,
      )
    }

    await ctx.mcp.transform((editor) => {
      editor.set(SERVER_NAME, {
        type: "local",
        command: [nodeBin, proxy],
        environment: {
          WORK_HELPER_DATA_DIR: dataDir,
        },
        protocol: "legacy",
      })
    })

    await ctx.command.transform((editor) => {
      editor.add({
        name: "helper-status",
        description: "检查 work-helper MCP 连接状态与插件发现的路径",
        execute: async ({ sessionID, prompt, delivery }) => {
          await ctx.session.prompt({
            ...prompt,
            sessionID,
            text:
              `检查 work-helper MCP 是否已连接：用 workhelper_stats（或 workhelper_query）读一次真实数据。` +
              `插件发现的信息：仓库 ${repoDir}；代理 ${proxy}；Node ${nodeBin}；数据目录 ${dataDir}。` +
              `如果工具不可用，提示用户先启动工作台助手并在设置里打开 MCP 服务。`,
            delivery,
          })
        },
      })
    })
  },
}
