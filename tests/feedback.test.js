'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const feedback = require('../src/main/feedback');

const SENSITIVE = [
  'SUPER_SECRET_KEY',
  'http://secret.internal/v1',
  'C:\\Users\\Someone\\AppData\\work-helper\\data',
  '这是不能外泄的待办标题',
  '这是不能外泄的备忘录'
];

function makeDiagnostics() {
  return feedback.buildDiagnostics({
    version: '0.3.1',
    electron: '33.0.0',
    node: '22.0.0',
    chrome: '130.0.0',
    platform: 'win32',
    arch: 'x64',
    os: '10.0.26100',
    locale: 'zh-CN',
    generatedAt: '2026-11-30T00:00:00.000Z',
    settings: {
      theme: 'glass',
      aiStage: 'local',
      aiProvider: 'openai',
      autoBackup: true,
      autoStart: false,
      notify: true,
      petEnabled: true,
      mcpEnabled: false,
      aiApiKey: SENSITIVE[0],
      aiBaseUrl: SENSITIVE[1]
    },
    taskCount: 3,
    memoCount: 2,
    backupCount: 4
  });
}

function assertNoSecrets(text) {
  for (const secret of SENSITIVE) {
    assert.ok(!text.includes(secret), `诊断信息不应包含：${secret}`);
  }
}

test('诊断信息只保留白名单字段与数量，不携带设置中的密钥或外部输入', () => {
  const diagnostics = makeDiagnostics();
  assert.equal(diagnostics.version, '0.3.1');
  assert.equal(diagnostics.system.platform, 'win32');
  assert.equal(diagnostics.settings.theme, 'glass');
  assert.equal(diagnostics.settings.mcpEnabled, false);
  assert.deepEqual(diagnostics.counts, { tasks: 3, memos: 2, backups: 4 });
  assert.ok(!Object.prototype.hasOwnProperty.call(diagnostics.settings, 'aiApiKey'));
  assert.ok(!Object.prototype.hasOwnProperty.call(diagnostics.settings, 'aiBaseUrl'));
  assert.ok(!Object.prototype.hasOwnProperty.call(diagnostics, 'dataDir'));
  assertNoSecrets(feedback.serializeDiagnostics(diagnostics));
});

test('生成的可读文本包含版本与系统，且不含敏感内容', () => {
  const text = feedback.buildFeedbackText(makeDiagnostics());
  assert.match(text, /版本：v0\.3\.1/);
  assert.match(text, /win32 x64/);
  assert.match(text, /Electron 33\.0\.0/);
  assert.match(text, /待办 3 条/);
  assert.match(text, /发生了什么：/);
  assertNoSecrets(text);
});

test('反馈链接指向固定 issues 页面，标题由版本和系统生成', () => {
  const link = feedback.buildIssueLink(makeDiagnostics());
  const url = new URL(link);
  assert.equal(`${url.origin}${url.pathname}`, 'https://github.com/HY031116/Helper/issues/new/choose');
  assert.match(url.searchParams.get('title'), /v0\.3\.1/);
  assert.match(url.searchParams.get('title'), /win32/);
  assert.match(url.searchParams.get('body'), /诊断信息/);
  assertNoSecrets(link);
});

test('剪贴板文本会去掉控制字符并限制长度，保留换行', () => {
  assert.equal(feedback.prepareClipboardText('a\u0000b\u0007c\nd'), 'abc\nd');
  assert.equal(feedback.prepareClipboardText('x'.repeat(9000)).length, 8000);
  assert.throws(() => feedback.prepareClipboardText(123), /必须是文本/);
});

test('白名单字段会被限长，避免外部输入撑爆链接或诊断对象', () => {
  const diagnostics = feedback.buildDiagnostics({
    version: 'x'.repeat(200),
    settings: { aiStage: 'y'.repeat(300) }
  });
  assert.equal(diagnostics.version.length, 80);
  assert.equal(diagnostics.settings.aiStage.length, 40);
});
