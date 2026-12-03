'use strict';

/**
 * 反馈与诊断信息的纯逻辑。
 * 原则：只收集版本、系统、运行时、设置开关与数量，绝不携带
 * 待办标题、备忘录内容、模型密钥、token 或数据文件路径。
 */

const ISSUES_URL = 'https://github.com/HY031116/Helper/issues/new/choose';
const DIAG_FILE_NAME = 'work-helper-diagnostics.json';
const MAX_TEXT_LENGTH = 8000;

/** 只保留安全值：字符串去掉控制字符并限长，布尔原样，其他转为字符串。 */
function safeString(value, maxLength) {
  const text = String(value == null ? '' : value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim();
  return maxLength ? text.slice(0, maxLength) : text;
}

/**
 * 构造脱敏诊断对象。调用方传入的 settings 只允许白名单字段被读取。
 */
function buildDiagnostics(input) {
  const opts = input || {};
  const settings = opts.settings || {};
  return {
    app: 'WorkHelper',
    version: safeString(opts.version, 80) || 'unknown',
    runtime: {
      electron: safeString(opts.electron, 40),
      node: safeString(opts.node, 40),
      chrome: safeString(opts.chrome, 40)
    },
    system: {
      platform: safeString(opts.platform, 40),
      arch: safeString(opts.arch, 40),
      os: safeString(opts.os, 80),
      locale: safeString(opts.locale, 40)
    },
    settings: {
      theme: safeString(settings.theme, 40),
      autoBackup: !!settings.autoBackup,
      autoStart: !!settings.autoStart,
      notify: !!settings.notify,
      petEnabled: !!settings.petEnabled,
      mcpEnabled: !!settings.mcpEnabled,
      aiStage: safeString(settings.aiStage, 40),
      aiProvider: safeString(settings.aiProvider, 40)
    },
    counts: {
      tasks: Number(opts.taskCount) || 0,
      memos: Number(opts.memoCount) || 0,
      backups: Number(opts.backupCount) || 0
    },
    generatedAt: safeString(opts.generatedAt, 40) || new Date().toISOString()
  };
}

/** 保存为文件用的格式化 JSON。 */
function serializeDiagnostics(diagnostics) {
  return JSON.stringify(diagnostics, null, 2);
}

/** 便于粘贴到 Issue 的可读文本，字段来自已脱敏的诊断对象。 */
function buildFeedbackText(diagnostics) {
  const d = diagnostics || {};
  const runtime = d.runtime || {};
  const system = d.system || {};
  const settings = d.settings || {};
  const counts = d.counts || {};
  return [
    `版本：v${d.version || 'unknown'}`,
    `系统：${system.platform || '未知'} ${system.arch || ''} ${system.os || ''}`.replace(/\s+/g, ' ').trim(),
    `运行时：Electron ${runtime.electron || '未知'} / Node ${runtime.node || '未知'} / Chrome ${runtime.chrome || '未知'}`,
    `界面语言：${system.locale || '未知'}`,
    `设置：主题=${settings.theme || '默认'}，自动备份=${settings.autoBackup ? '开' : '关'}，开机自启=${settings.autoStart ? '开' : '关'}，通知=${settings.notify ? '开' : '关'}，桌宠=${settings.petEnabled ? '开' : '关'}，MCP=${settings.mcpEnabled ? '开' : '关'}`,
    `AI 模式：${settings.aiStage || '未设置'} / ${settings.aiProvider || '未设置'}`,
    `数据数量：待办 ${counts.tasks || 0} 条，备忘录 ${counts.memos || 0} 条，备份 ${counts.backups || 0} 份`,
    `生成时间：${d.generatedAt || '未知'}`,
    '',
    '（以下请自行填写，不要粘贴待办标题、备忘录或 token）',
    '发生了什么：',
    '复现步骤：'
  ].join('\n');
}

/** 只指向固定的反馈页面；标题与正文由我们生成，不接收外部输入。 */
function buildIssueLink(diagnostics) {
  const d = diagnostics || {};
  const system = d.system || {};
  const title = `[反馈] v${d.version || 'unknown'} · ${system.platform || '未知平台'}`;
  const body = [
    '**发生了什么**',
    '',
    '（请在这里填写）',
    '',
    '**复现步骤**',
    '1.',
    '2.',
    '',
    `环境：v${d.version || 'unknown'} / ${system.platform || '未知'} ${system.arch || ''}`.replace(/\s+/g, ' ').trim(),
    '',
    '诊断信息可从「设置 → 关于与反馈」复制或保存后附加。请勿粘贴待办标题、备忘录内容或 token。'
  ].join('\n');
  return `${ISSUES_URL}?${new URLSearchParams({ title, body }).toString()}`;
}

/** 写入剪贴板前的最后一道清洗：去控制字符、限长，保留换行与制表符。 */
function prepareClipboardText(text) {
  if (typeof text !== 'string') throw new Error('复制内容必须是文本');
  return text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .slice(0, MAX_TEXT_LENGTH);
}

module.exports = {
  ISSUES_URL,
  DIAG_FILE_NAME,
  buildDiagnostics,
  serializeDiagnostics,
  buildFeedbackText,
  buildIssueLink,
  prepareClipboardText
};
