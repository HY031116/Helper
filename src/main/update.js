'use strict';

/**
 * 自动更新的纯逻辑：版本比较、Release 解析、校验和解析。
 * 不依赖 Electron，也不访问文件系统，便于单独测试。
 */

const crypto = require('crypto');

const API_URL = 'https://api.github.com/repos/HY031116/Helper/releases/latest';

function parseVersion(input) {
  const match = String(input == null ? '' : input).trim().match(/^v?(\d+)\.(\d+)\.(\d+)$/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return null;
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1;
  }
  return 0;
}

function isNewer(current, candidate) {
  const result = compareVersions(candidate, current);
  return result === 1;
}

function parseRelease(release) {
  if (!release || !release.tag_name || release.draft || release.prerelease) return null;
  const version = parseVersion(release.tag_name);
  if (!version) return null;
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const zip = assets.find((asset) => asset &&
    /win-x64\.zip$/i.test(asset.name) && asset.state === 'uploaded' && asset.browser_download_url);
  const sums = assets.find((asset) => asset &&
    /^SHA256SUMS\.txt$/i.test(asset.name) && asset.state === 'uploaded' && asset.browser_download_url);
  if (!zip || !sums) return null;
  return {
    tag: release.tag_name,
    version: release.tag_name.replace(/^v/, ''),
    notes: typeof release.body === 'string' ? release.body : '',
    zipUrl: zip.browser_download_url,
    sumsUrl: sums.browser_download_url,
    zipName: zip.name
  };
}

/** 从 SHA256SUMS.txt 中取指定文件名的摘要 */
function checksumFor(text, fileName) {
  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    const match = line.trim().match(/^([a-fA-F0-9]{64})\s{2}(.+)$/);
    if (match && match[2].trim() === fileName) return match[1].toLowerCase();
  }
  return null;
}

function sha256Matches(buffer, expected) {
  if (!expected || !Buffer.isBuffer(buffer)) return false;
  const actual = crypto.createHash('sha256').update(buffer).digest('hex');
  return actual === String(expected).toLowerCase();
}

module.exports = { API_URL, parseVersion, compareVersions, isNewer, parseRelease, checksumFor, sha256Matches };
