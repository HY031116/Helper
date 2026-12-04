'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const updater = require('../src/main/update');

test('版本比较：支持 v 前缀、补丁版本与非法输入', () => {
  assert.deepStrictEqual(updater.parseVersion('v0.3.4'), [0, 3, 4]);
  assert.deepStrictEqual(updater.parseVersion('0.3.4'), [0, 3, 4]);
  assert.strictEqual(updater.parseVersion('beta'), null);
  assert.strictEqual(updater.compareVersions('v0.3.4', '0.3.4'), 0);
  assert.strictEqual(updater.compareVersions('0.3.5', '0.3.4'), 1);
  assert.strictEqual(updater.compareVersions('0.2.9', '0.3.0'), -1);
  assert.strictEqual(updater.isNewer('0.3.4', 'v0.3.5'), true);
  assert.strictEqual(updater.isNewer('0.3.4', '0.3.4'), false);
  assert.strictEqual(updater.isNewer('0.3.4', 'bad'), false);
});

test('Release 解析：只接受已上传的 Windows ZIP 与校验文件', () => {
  const release = {
    tag_name: 'v0.3.5', draft: false, prerelease: false, body: '发布说明',
    assets: [
      { name: 'SHA256SUMS.txt', state: 'uploaded', browser_download_url: 'https://x/sums' },
      { name: 'WorkHelper-0.3.5-win-x64.zip', state: 'uploaded', browser_download_url: 'https://x/zip' }
    ]
  };
  const info = updater.parseRelease(release);
  assert.strictEqual(info.version, '0.3.5');
  assert.strictEqual(info.tag, 'v0.3.5');
  assert.strictEqual(info.notes, '发布说明');
  assert.strictEqual(info.zipUrl, 'https://x/zip');
  assert.strictEqual(info.sumsUrl, 'https://x/sums');
  assert.strictEqual(info.zipName, 'WorkHelper-0.3.5-win-x64.zip');

  assert.strictEqual(updater.parseRelease({ ...release, prerelease: true }), null);
  assert.strictEqual(updater.parseRelease({
    ...release, assets: release.assets.filter((asset) => asset.name !== 'SHA256SUMS.txt')
  }), null);
});

test('校验和解析与 SHA256 比对', () => {
  const name = 'WorkHelper-0.3.4-win-x64.zip';
  const buffer = Buffer.from('release payload');
  const hash = crypto.createHash('sha256').update(buffer).digest('hex');
  const sums = `aaaa  other.zip\n${hash}  ${name}\n`;
  assert.strictEqual(updater.checksumFor(sums, name), hash);
  assert.strictEqual(updater.checksumFor(sums, 'missing.zip'), null);
  assert.strictEqual(updater.sha256Matches(buffer, hash), true);
  assert.strictEqual(updater.sha256Matches(buffer, '0'.repeat(64)), false);
  assert.strictEqual(updater.sha256Matches(buffer, null), false);
});
