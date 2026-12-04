'use strict';

/**
 * 数据存储层 - 纯本地 JSON 文件存储
 * 数据主权第一原则：所有待办、备忘录、设置、AI 会话记录全部存于本机
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app } = require('electron');

/* ---------- 路径 ---------- */
function getDataDir() {
  // 允许通过环境变量覆盖（测试用）
  if (process.env.WORK_HELPER_DATA_DIR) return process.env.WORK_HELPER_DATA_DIR;
  return path.join(app.getPath('userData'), 'data');
}

const DATA_DIR = getDataDir();
const WORKLOG_FILE = path.join(DATA_DIR, 'worklog.json');
const TASKS_FILE = path.join(DATA_DIR, 'tasks.json');
const MEMOS_FILE = path.join(DATA_DIR, 'memos.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const CHAT_FILE = path.join(DATA_DIR, 'chat.json');
const AGENT_STATE_FILE = path.join(DATA_DIR, 'agent-state.json');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
// 跨文件提交日志：多文件写入先记录完整目标状态，崩溃后启动时重放
const COMMIT_JOURNAL_FILE = path.join(DATA_DIR, '.commit-journal.json');
const JOURNAL_TARGETS = new Map([
  ['tasks.json', TASKS_FILE],
  ['memos.json', MEMOS_FILE],
  ['worklog.json', WORKLOG_FILE],
  ['settings.json', SETTINGS_FILE],
  ['chat.json', CHAT_FILE],
  ['agent-state.json', AGENT_STATE_FILE]
]);

/* ---------- 工具 ---------- */
function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    const raw = fs.readFileSync(file, 'utf-8');
    return JSON.parse(raw);
  } catch (e) {
    // 不静默丢弃：把损坏文件留作现场，避免下次保存时用默认值覆盖掉全部数据
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const kept = `${file}.corrupt-${stamp}`;
      if (!fs.existsSync(kept)) fs.renameSync(file, kept);
      console.error('[store] 数据文件损坏，已保留现场:', kept, e.message);
    } catch (keepError) {
      console.error('[store] 数据文件损坏，且无法保留现场:', file, keepError.message);
    }
    return fallback;
  }
}

function writeJson(file, data) {
  ensureDir(path.dirname(file));
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8');
  fs.renameSync(tmp, file); // 原子写入，避免写一半损坏
}

/**
 * 跨文件提交：先把所有目标文件的完整内容写入日志，再逐个落盘，最后删除日志。
 * 单个文件本身就是原子写入，不需要日志；多个文件才需要，避免崩溃时只写入其中一部分。
 * 日志保留意味着上次提交未走完，下次启动会重放全部目标文件。
 */
function commitFiles(entries) {
  const seen = new Set();
  const targets = [];
  for (const entry of entries) {
    if (!entry || !entry.file || seen.has(entry.file)) continue;
    seen.add(entry.file);
    targets.push(entry);
  }
  if (!targets.length) return;
  if (targets.length === 1) {
    writeJson(targets[0].file, targets[0].data);
    return;
  }
  writeJson(COMMIT_JOURNAL_FILE, {
    version: 1,
    createdAt: Date.now(),
    files: targets.map((entry) => ({ name: path.basename(entry.file), data: entry.data }))
  });
  for (const entry of targets) writeJson(entry.file, entry.data);
  // 不 try/catch：写入失败时保留日志，启动恢复会重放，不会被误判为已提交
  fs.unlinkSync(COMMIT_JOURNAL_FILE);
}

/** 启动时重放未完成的多文件提交；只接受白名单内的文件名，避免日志被篡改后写任意路径 */
function recoverPendingCommit() {
  if (!fs.existsSync(COMMIT_JOURNAL_FILE)) return;
  let journal;
  try {
    journal = JSON.parse(fs.readFileSync(COMMIT_JOURNAL_FILE, 'utf-8'));
  } catch (error) {
    // 日志读不出来就无法判断哪些文件已落盘，保留现场供人工恢复，避免盲目覆盖
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const kept = `${COMMIT_JOURNAL_FILE}.corrupt-${stamp}`;
      if (!fs.existsSync(kept)) fs.renameSync(COMMIT_JOURNAL_FILE, kept);
      console.error('[store] 提交日志损坏，已保留现场并跳过自动恢复:', kept, error.message);
    } catch (keepError) {
      console.error('[store] 提交日志损坏，且无法保留现场:', error.message);
    }
    return;
  }
  const files = journal && Array.isArray(journal.files) ? journal.files : [];
  let recovered = 0;
  for (const entry of files) {
    const target = entry && JOURNAL_TARGETS.get(entry.name);
    if (!target) continue;
    writeJson(target, entry.data);
    recovered += 1;
  }
  try { fs.unlinkSync(COMMIT_JOURNAL_FILE); } catch (error) { /* 已被清理或无法删除 */ }
  if (recovered) console.warn(`[store] 已重放未完成的提交，恢复 ${recovered} 个数据文件`);
}

function localDateKey(value) {
  const date = value instanceof Date ? value : new Date(value == null ? Date.now() : value);
  const pad = (number) => String(number).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function normalizeEstimatedMinutes(value) {
  if (value === null || value === undefined || value === '') return null;
  const minutes = Math.round(Number(value));
  return Number.isFinite(minutes) ? Math.max(5, Math.min(480, minutes)) : null;
}

const WORK_LOG_KINDS = new Set(['outcome', 'progress', 'blocker', 'decision', 'next']);

function normalizeWorkLogs(value) {
  if (!Array.isArray(value)) return [];
  return value.map((entry, index) => {
    const text = String(entry && entry.text || '').trim().slice(0, 1000);
    if (!text) return null;
    const createdAt = Number(entry && entry.createdAt) || Date.now();
    return {
      id: String(entry && entry.id || `log-${createdAt}-${index + 1}`).slice(0, 100),
      kind: WORK_LOG_KINDS.has(entry && entry.kind) ? entry.kind : 'progress',
      text,
      createdAt,
      updatedAt: Number(entry && entry.updatedAt) || createdAt
    };
  }).filter(Boolean).slice(-200);
}

/* ---------- 种子数据 ---------- */
function seedTasks() {
  const now = new Date();
  const pad = (n) => (n < 10 ? '0' + n : '' + n);
  const dueOf = (offsetDays, hh, mm) => {
    const d = new Date(now);
    d.setDate(d.getDate() + offsetDays);
    d.setHours(hh, mm, 0, 0);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(hh)}:${pad(mm)}`;
  };
  return [
    { id: 1, title: '交周报', desc: '汇总本周进展与下周计划', pri: 4, due: dueOf(0, 18, 0), tags: ['工作'], project: '日常工作', status: 'todo', repeat: 'weekly', remind: 30, children: [], createdAt: Date.now() },
    { id: 2, title: '写季度方案', desc: 'Q3 规划初稿', pri: 3, due: dueOf(1, 17, 0), tags: ['工作'], project: 'Q3 规划', status: 'todo', repeat: '', remind: 30, children: ['搭框架', '写初稿', '内部校对'], createdAt: Date.now() },
    { id: 3, title: '回复客户邮件', desc: '报价单过期问题', pri: 2, due: dueOf(0, 10, 30), tags: ['工作'], project: '客户跟进', status: 'doing', repeat: '', remind: 0, children: [], createdAt: Date.now() },
    { id: 4, title: '整理报销单据', desc: '上月差旅报销', pri: 1, due: dueOf(2, 12, 0), tags: ['财务'], project: '个人事务', status: 'todo', repeat: '', remind: 60, children: [], createdAt: Date.now() },
    { id: 5, title: '预约年度体检', desc: '记得带医保卡', pri: 3, due: dueOf(-1, 9, 0), tags: ['生活'], project: '健康', status: 'todo', repeat: '', remind: 30, children: [], createdAt: Date.now() },
    { id: 6, title: '团队周会', desc: '', pri: 2, due: dueOf(0, 15, 0), tags: ['工作'], project: '日常工作', status: 'done', repeat: 'weekly', remind: 10, children: [], createdAt: Date.now() },
    { id: 7, title: '学习 TypeScript 泛型', desc: '看完文档第三章', pri: 1, due: null, tags: ['学习'], project: '技能提升', status: 'done', repeat: '', remind: 0, children: [], createdAt: Date.now() },
    { id: 8, title: '更新个人 OKR', desc: '', pri: 2, due: dueOf(4, 20, 0), tags: ['工作'], project: 'Q3 规划', status: 'todo', repeat: '', remind: 30, children: [], createdAt: Date.now() }
  ];
}

/* ---------- 状态 ---------- */
let worklog = { version: 1, days: {}, seq: 0 };
let tasks = [];
let memos = [];
let settings = {};
let chatLog = [];
let agentState = {};
let seq = 100;
let memoSeq = 1000;
let agentTransactionDepth = 0;
const agentTransactions = new Map();

/* ---------- 初始化 ---------- */
function init() {
  agentTransactions.clear();
  // 必须在读取任何数据文件之前重放，否则可能读到提交中途的不一致状态
  recoverPendingCommit();
  const savedLog = readJson(WORKLOG_FILE, null);
  worklog = savedLog && savedLog.days && typeof savedLog.days === 'object' ? savedLog : { version: 1, days: {}, seq: 0 };
  worklog.days = Object.fromEntries(Object.entries(worklog.days).filter(([date, day]) => /^\d{4}-\d{2}-\d{2}$/.test(date) && day && Array.isArray(day.items)));
  worklog.seq = Object.values(worklog.days).reduce((max, day) => day.items.reduce((value, item) => Math.max(value, Number(item.id) || 0), max), Number(worklog.seq) || 0);
  ensureDir(DATA_DIR);
  ensureDir(BACKUP_DIR);

  tasks = readJson(TASKS_FILE, null);
  if (!tasks || !Array.isArray(tasks)) {
    tasks = seedTasks();
    saveTasks();
  }
  // 计算最大 id
  tasks.forEach((t) => { if (t.id > seq) seq = t.id; });
  tasks = tasks.map((task) => Object.assign({}, task, {
    estimatedMinutes: normalizeEstimatedMinutes(task && task.estimatedMinutes),
    workLogs: normalizeWorkLogs(task && task.workLogs),
    updatedAt: Number(task && task.updatedAt) || Number(task && task.createdAt) || Date.now()
  }));

  memos = readJson(MEMOS_FILE, []);
  if (!Array.isArray(memos)) memos = [];
  memoSeq = 1000;
  memos = memos.map(normalizeMemo);
  memos.forEach((memo) => { if (memo.id > memoSeq) memoSeq = memo.id; });

  settings = Object.assign({}, getDefaultSettings(), readJson(SETTINGS_FILE, {}));
  chatLog = readJson(CHAT_FILE, []);
  agentState = normalizeAgentState(readJson(AGENT_STATE_FILE, {}));
}

function getDefaultSettings() {
  return {
    autoBackup: true,
    autoStart: false,
    autoCheckUpdates: false, // 自动检查更新默认关闭，下载与安装始终需要用户确认
    notify: true,
    theme: 'glass', // 'glass' | 'mono' | 'dark' 默认液态玻璃；旧 light/auto 由渲染端归一为 glass
    aiStage: 'mock', // 'mock' | 'llm' 默认本地规则引擎，用户显式选择后才调用真实模型
    aiProvider: 'openai', // 'openai' | 'deepseek' | 'custom'
    aiBaseUrl: '',
    aiApiKey: '',
    aiModel: '',
    aiTemperature: 0.2,
    petPosition: null, // { x, y } 桌宠位置
    petEnabled: true, // 桌宠是否显示
    mcpEnabled: false, // MCP 服务默认关闭：开启后本机其他 AI agent 可读写待办与备忘录
    workHours: {
      start: '09:00',
      end: '18:00',
      days: [1, 2, 3, 4, 5] // 0=周日 … 6=周六
    },
    shortcuts: { ai: 'CommandOrControl+J', newTask: 'CommandOrControl+N' }
  };
}

/* 归一化工作时间设置，防御非法输入 */
function normalizeWorkHours(value) {
  const source = value && typeof value === 'object' ? value : {};
  const validTime = (v, fallback) => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(String(v || '')) ? String(v) : fallback;
  const start = validTime(source.start, '09:00');
  let end = validTime(source.end, '18:00');
  if (end <= start) end = '18:00';
  const allDays = [0, 1, 2, 3, 4, 5, 6];
  const days = Array.isArray(source.days)
    ? [...new Set(source.days.map((d) => Number(d)).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort()
    : null;
  return { start, end, days: days && days.length ? days : allDays.slice(1, 6) };
}

/* ---------- 待办 CRUD ---------- */
function getAllTasks() {
  return tasks.filter((t) => !t._deleted);
}

function getTask(id) {
  return tasks.find((t) => t.id === id && !t._deleted) || null;
}

function nextId() {
  return ++seq;
}

/* ---------- 备忘录 CRUD ---------- */
function normalizeMemo(data) {
  const now = Date.now();
  return {
    id: Number(data && data.id) || ++memoSeq,
    title: String(data && data.title || '').trim() || '无标题备忘录',
    content: String(data && data.content || ''),
    tags: Array.isArray(data && data.tags)
      ? data.tags.map((tag) => String(tag).trim()).filter(Boolean).slice(0, 5)
      : [],
    pinned: !!(data && data.pinned),
    createdAt: Number(data && data.createdAt) || now,
    updatedAt: Number(data && data.updatedAt) || now,
    ...(data && data._deleted ? { _deleted: true, deletedAt: Number(data.deletedAt) || now } : {})
  };
}

function getAllMemos() {
  return memos
    .filter((memo) => !memo._deleted)
    .slice()
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
}

function getMemo(id) {
  return memos.find((memo) => memo.id === Number(id) && !memo._deleted) || null;
}

function createMemo(data) {
  const memo = normalizeMemo(Object.assign({}, data, { id: ++memoSeq }));
  memos.push(memo);
  saveMemos();
  return memo;
}

function updateMemo(id, patch) {
  const memo = getMemo(id);
  if (!memo) throw new Error('备忘录不存在');
  if (patch.title !== undefined) memo.title = String(patch.title).trim() || '无标题备忘录';
  if (patch.content !== undefined) memo.content = String(patch.content);
  if (patch.tags !== undefined) {
    memo.tags = Array.isArray(patch.tags)
      ? patch.tags.map((tag) => String(tag).trim()).filter(Boolean).slice(0, 5)
      : [];
  }
  if (patch.pinned !== undefined) memo.pinned = !!patch.pinned;
  memo.updatedAt = Date.now();
  saveMemos();
  return memo;
}

function deleteMemo(id) {
  const memo = getMemo(id);
  if (!memo) throw new Error('备忘录不存在');
  memo._deleted = true;
  memo.deletedAt = Date.now();
  saveMemos();
  return { ok: true, id: memo.id };
}

function getDeletedMemos() {
  return memos.filter((memo) => memo._deleted).slice().sort((a, b) => b.deletedAt - a.deletedAt);
}

function restoreMemo(id) {
  const memo = memos.find((item) => item.id === Number(id));
  if (!memo) throw new Error('备忘录不存在');
  delete memo._deleted;
  delete memo.deletedAt;
  memo.updatedAt = Date.now();
  saveMemos();
  return memo;
}

function emptyMemoTrash() {
  memos = memos.filter((memo) => !memo._deleted);
  saveMemos();
  return { ok: true };
}

function purgeMemo(id) {
  const memo = memos.find((item) => item.id === Number(id) && item._deleted);
  if (!memo) throw new Error('回收站中没有这条备忘录');
  memos = memos.filter((item) => item.id !== memo.id);
  saveMemos();
  return { ok: true, id: memo.id };
}

function batchUpdateMemos(ids, patch) {
  const unique = [...new Set(Array.isArray(ids) ? ids : [])].map(Number).filter(Number.isInteger);
  let updated = 0;
  let skipped = 0;
  unique.forEach((id) => {
    try {
      updateMemo(id, patch);
      updated += 1;
    } catch (error) {
      skipped += 1;
    }
  });
  return { updated, skipped };
}

function batchDeleteMemos(ids) {
  const unique = [...new Set(Array.isArray(ids) ? ids : [])].map(Number).filter(Number.isInteger);
  const deletedIds = [];
  let skipped = 0;
  unique.forEach((id) => {
    try {
      deleteMemo(id);
      deletedIds.push(id);
    } catch (error) {
      skipped += 1;
    }
  });
  return { deleted: deletedIds.length, skipped, deletedIds };
}

function batchRestoreMemos(ids) {
  const unique = [...new Set(Array.isArray(ids) ? ids : [])].map(Number).filter(Number.isInteger);
  const restoredIds = [];
  let skipped = 0;
  unique.forEach((id) => {
    try {
      restoreMemo(id);
      restoredIds.push(id);
    } catch (error) {
      skipped += 1;
    }
  });
  return { restored: restoredIds.length, skipped, restoredIds };
}

function importMemos(list) {
  if (!Array.isArray(list)) throw new Error('备忘录导入格式不正确');
  const imported = list.filter((item) => item && (item.title || item.content)).map((item) => {
    const memo = normalizeMemo(Object.assign({}, item, { id: ++memoSeq, _deleted: false }));
    memos.push(memo);
    return memo;
  });
  saveMemos();
  return imported;
}

function createTaskRecord(data) {
  const now = Date.now();
  const task = {
    id: nextId(),
    title: String(data.title || '').trim(),
    desc: String(data.desc || '').trim(),
    pri: [1, 2, 3, 4].includes(Number(data.pri)) ? Number(data.pri) : 2,
    due: data.due || null,
    tags: Array.isArray(data.tags) ? data.tags.slice(0, 5) : [],
    project: String(data.project || ''),
    status: ['todo', 'doing', 'done', 'archived'].includes(data.status) ? data.status : 'todo',
    repeat: ['', 'daily', 'weekly', 'monthly'].includes(data.repeat) ? data.repeat : '',
    remind: [0, 10, 30, 60].includes(Number(data.remind)) ? Number(data.remind) : 30,
    estimatedMinutes: normalizeEstimatedMinutes(data.estimatedMinutes),
    children: normalizeChildren(data.children),
    workLogs: normalizeWorkLogs(data.workLogs),
    completedAt: data.completedAt || null,
    repeatSourceId: data.repeatSourceId != null ? Number(data.repeatSourceId) : null,
    repeatNextId: data.repeatNextId != null ? Number(data.repeatNextId) : null,
    order: data.order != null ? Number(data.order) : Date.now(),
    createdAt: now,
    updatedAt: now
  };
  if (!task.title) throw new Error('标题不能为空');
  tasks.push(task);
  return task;
}

function createTask(data) {
  const task = createTaskRecord(data);
  saveTasks();
  return task;
}

function cloneData(value) {
  return JSON.parse(JSON.stringify(value));
}

function captureAgentDataState() {
  return {
    worklog: cloneData(worklog),
    tasks: cloneData(tasks),
    memos: cloneData(memos),
    seq,
    memoSeq
  };
}

function applyAgentDataState(snapshot) {
  worklog = cloneData(snapshot.worklog || { version: 1, days: {}, seq: 0 });
  tasks = cloneData(snapshot.tasks);
  memos = cloneData(snapshot.memos);
  seq = snapshot.seq;
  memoSeq = snapshot.memoSeq;
}

function persistAgentDataState() {
  commitFiles([
    { file: WORKLOG_FILE, data: worklog },
    { file: TASKS_FILE, data: tasks },
    { file: MEMOS_FILE, data: memos }
  ]);
}

function sameAgentDataState(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function rememberAgentTransaction(before, after) {
  const id = `agent-tx-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  agentTransactions.set(id, { before, after, createdAt: Date.now() });
  while (agentTransactions.size > 10) agentTransactions.delete(agentTransactions.keys().next().value);
  return id;
}

function runAgentTransaction(operation) {
  if (typeof operation !== 'function') throw new Error('组合操作无效');
  if (agentTransactionDepth) return { value: operation(), transactionId: null };
  const before = captureAgentDataState();
  agentTransactionDepth += 1;
  let value;
  let after;
  try {
    value = operation();
    after = captureAgentDataState();
  } catch (error) {
    applyAgentDataState(before);
    throw error;
  } finally {
    agentTransactionDepth -= 1;
  }
  try {
    persistAgentDataState();
    return { value, transactionId: rememberAgentTransaction(before, after) };
  } catch (error) {
    applyAgentDataState(before);
    try { persistAgentDataState(); } catch (rollbackError) { error.rollbackError = rollbackError; }
    throw error;
  }
}

function restoreAgentTransaction(transactionId) {
  const transaction = agentTransactions.get(String(transactionId || ''));
  if (!transaction) return { ok: false, reason: 'expired', message: '这次组合操作已过期，无法撤销' };
  const current = captureAgentDataState();
  if (!sameAgentDataState(current, transaction.after)) {
    return { ok: false, reason: 'conflict', message: '组合操作之后数据又发生了变化，本次撤销未执行' };
  }
  applyAgentDataState(transaction.before);
  persistAgentDataState();
  agentTransactions.delete(String(transactionId));
  return { ok: true };
}

function saveTaskAndMemoState() {
  commitFiles([
    { file: WORKLOG_FILE, data: worklog },
    { file: TASKS_FILE, data: tasks },
    { file: MEMOS_FILE, data: memos }
  ]);
}

function createAdditions(input) {
  const taskInputs = Array.isArray(input && input.tasks) ? input.tasks : [];
  const memoInputs = Array.isArray(input && input.memos) ? input.memos : [];
  if (!taskInputs.length && !memoInputs.length) throw new Error('没有可创建的内容');
  taskInputs.forEach((data) => {
    if (!data || !String(data.title || '').trim()) throw new Error('待办标题不能为空');
  });
  memoInputs.forEach((data) => {
    if (!data || (!String(data.title || '').trim() && !String(data.content || '').trim())) {
      throw new Error('备忘录内容不能为空');
    }
  });

  const before = { tasks: cloneData(tasks), memos: cloneData(memos), seq, memoSeq };
  try {
    const createdTasks = taskInputs.map((data) => createTaskRecord(data));
    const createdMemos = memoInputs.map((data) => {
      const memo = normalizeMemo(Object.assign({}, data, { id: ++memoSeq }));
      memos.push(memo);
      return memo;
    });
    saveTaskAndMemoState();
    return { tasks: createdTasks, memos: createdMemos };
  } catch (error) {
    tasks = before.tasks;
    memos = before.memos;
    seq = before.seq;
    memoSeq = before.memoSeq;
    try { saveTaskAndMemoState(); } catch (rollbackError) {
      error.rollbackError = rollbackError;
    }
    throw error;
  }
}

function removeCreatedAdditions(expected) {
  const expectedTasks = Array.isArray(expected && expected.tasks) ? expected.tasks : [];
  const expectedMemos = Array.isArray(expected && expected.memos) ? expected.memos : [];
  const actualTasks = expectedTasks.map((entry) => tasks.find((task) => task.id === Number(entry.id)) || null);
  const actualMemos = expectedMemos.map((entry) => memos.find((memo) => memo.id === Number(entry.id)) || null);
  const missing = actualTasks.some((item) => !item) || actualMemos.some((item) => !item);
  if (missing) return { ok: false, reason: 'missing', message: '部分新增内容已不存在，未执行整体撤销' };
  const changed = actualTasks.some((item, index) => JSON.stringify(item) !== JSON.stringify(expectedTasks[index])) ||
    actualMemos.some((item, index) => JSON.stringify(item) !== JSON.stringify(expectedMemos[index]));
  if (changed) return { ok: false, reason: 'conflict', message: '部分新增内容后来被修改过，未执行整体撤销' };

  const taskIds = new Set(expectedTasks.map((entry) => Number(entry.id)));
  const memoIds = new Set(expectedMemos.map((entry) => Number(entry.id)));

  const before = { tasks: cloneData(tasks), memos: cloneData(memos) };
  try {
    tasks = tasks.filter((task) => !taskIds.has(task.id));
    memos = memos.filter((memo) => !memoIds.has(memo.id));
    saveTaskAndMemoState();
    return { ok: true, taskCount: taskIds.size, memoCount: memoIds.size };
  } catch (error) {
    tasks = before.tasks;
    memos = before.memos;
    try { saveTaskAndMemoState(); } catch (rollbackError) {
      error.rollbackError = rollbackError;
    }
    throw error;
  }
}

/* 子待办规范化：字符串 → { id, title, done } */
function normalizeChildren(children) {
  if (!Array.isArray(children)) return [];
  return children.map((c) => {
    if (typeof c === 'string') return { id: nextId(), title: c, done: false };
    return {
      id: c.id != null ? c.id : nextId(),
      title: String(c.title || '').trim(),
      done: !!(c.done)
    };
  }).filter((c) => c.title);
}

function applyTaskPatch(t, patch) {
  if (patch.title !== undefined) {
    const title = String(patch.title).trim();
    if (!title) throw new Error('标题不能为空');
    t.title = title;
  }
  if (patch.desc !== undefined) t.desc = String(patch.desc).trim();
  if (patch.pri !== undefined && [1, 2, 3, 4].includes(Number(patch.pri))) t.pri = Number(patch.pri);
  if (patch.due !== undefined) t.due = patch.due || null;
  if (patch.tags !== undefined) t.tags = Array.isArray(patch.tags) ? patch.tags.slice(0, 5) : [];
  if (patch.project !== undefined) t.project = String(patch.project || '');
  if (patch.status !== undefined && ['todo', 'doing', 'done', 'archived'].includes(patch.status)) {
    // 状态变更时记录完成时间（进入 done 时打点，离开 done 时清除）
    if (patch.status === 'done' && t.status !== 'done') t.completedAt = Date.now();
    if (patch.status !== 'done' && t.status === 'done') t.completedAt = null;
    if (patch.status === 'doing' && t.status !== 'doing') appendWorklogEvent('task_start', { taskId: t.id, title: t.title });
    if (patch.status === 'done' && t.status !== 'done') appendWorklogEvent('task_done', { taskId: t.id, title: t.title });
    t.status = patch.status;
  }
  if (patch.completedAt !== undefined) t.completedAt = patch.completedAt || null;
  if (patch.repeat !== undefined && ['', 'daily', 'weekly', 'monthly'].includes(patch.repeat)) t.repeat = patch.repeat;
  if (patch.repeatSourceId !== undefined) t.repeatSourceId = patch.repeatSourceId == null ? null : Number(patch.repeatSourceId);
  if (patch.repeatNextId !== undefined) t.repeatNextId = patch.repeatNextId == null ? null : Number(patch.repeatNextId);
  if (patch.remind !== undefined && [0, 10, 30, 60].includes(Number(patch.remind))) t.remind = Number(patch.remind);
  if (patch.estimatedMinutes !== undefined) t.estimatedMinutes = normalizeEstimatedMinutes(patch.estimatedMinutes);
  if (patch.children !== undefined) t.children = normalizeChildren(patch.children);
  if (patch.order !== undefined) t.order = Number(patch.order);
  t.updatedAt = Date.now();
  return t;
}

function addTaskWorkLog(taskId, input) {
  const task = getTask(Number(taskId));
  if (!task) throw new Error('待办不存在');
  const text = String(input && input.text || '').trim().slice(0, 1000);
  if (!text) throw new Error('工作记录不能为空');
  const now = Date.now();
  const log = {
    id: `log-${now}-${Math.random().toString(36).slice(2, 8)}`,
    kind: WORK_LOG_KINDS.has(input && input.kind) ? input.kind : 'progress',
    text,
    createdAt: now,
    updatedAt: now
  };
  task.workLogs = normalizeWorkLogs([...(task.workLogs || []), log]);
  task.updatedAt = now;
  saveTasks();
  return cloneData(log);
}

function updateTaskWorkLog(taskId, logId, patch) {
  const task = getTask(Number(taskId));
  if (!task) throw new Error('待办不存在');
  const logs = normalizeWorkLogs(task.workLogs);
  const log = logs.find((entry) => entry.id === String(logId));
  if (!log) throw new Error('工作记录不存在');
  if (patch && patch.text !== undefined) {
    const text = String(patch.text || '').trim().slice(0, 1000);
    if (!text) throw new Error('工作记录不能为空');
    log.text = text;
  }
  if (patch && patch.kind !== undefined && WORK_LOG_KINDS.has(patch.kind)) log.kind = patch.kind;
  log.updatedAt = Date.now();
  task.workLogs = logs;
  task.updatedAt = log.updatedAt;
  saveTasks();
  return cloneData(log);
}

function removeTaskWorkLog(taskId, logId) {
  const task = getTask(Number(taskId));
  if (!task) throw new Error('待办不存在');
  const logs = normalizeWorkLogs(task.workLogs);
  const next = logs.filter((entry) => entry.id !== String(logId));
  if (next.length === logs.length) throw new Error('工作记录不存在');
  task.workLogs = next;
  task.updatedAt = Date.now();
  saveTasks();
  return { ok: true, id: String(logId) };
}

function updateTask(id, patch) {
  if (!agentTransactionDepth) return runAgentTransaction(() => updateTask(id, patch)).value;
  const t = getTask(id);
  if (!t) throw new Error('待办不存在');
  applyTaskPatch(t, patch);
  saveTasks();
  return t;
}

function deleteTask(id) {
  const t = getTask(id);
  if (!t) throw new Error('待办不存在');
  t._deleted = true; // 软删除，支持撤销
  t.deletedAt = Date.now();
  saveTasks();
  return { ok: true, id };
}

function restoreTask(id) {
  const t = tasks.find((x) => x.id === id);
  if (!t) throw new Error('待办不存在');
  delete t._deleted;
  delete t.deletedAt;
  saveTasks();
  return t;
}

function archiveTask(id) {
  const t = getTask(id);
  if (!t) throw new Error('待办不存在');
  t.status = 'archived';
  saveTasks();
  return t;
}

function unarchiveTask(id) {
  const t = tasks.find((x) => x.id === id);
  if (!t) throw new Error('待办不存在');
  t.status = 'todo';
  saveTasks();
  return t;
}

function hardDeleteTask(id) {
  tasks = tasks.filter((t) => t.id !== id);
  saveTasks();
  return { ok: true, id };
}

function getDeletedTasks() {
  return tasks.filter((t) => t._deleted).slice().sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0));
}

function purgeTask(id) {
  const task = tasks.find((item) => item.id === Number(id) && item._deleted);
  if (!task) throw new Error('回收站中没有这条待办');
  tasks = tasks.filter((item) => item.id !== task.id);
  saveTasks();
  return { ok: true, id: task.id };
}

function emptyTrash() {
  tasks = tasks.filter((t) => !t._deleted);
  saveTasks();
  return { ok: true };
}

/* ---------- 批量操作 ---------- */
function batchUpdate(ids, patch) {
  if (!agentTransactionDepth) return runAgentTransaction(() => batchUpdate(ids, patch)).value;
  const updated = [];
  ids.forEach((id) => {
    try {
      updated.push(updateTask(id, patch));
    } catch (e) { /* 跳过不存在的 */ }
  });
  saveTasks();
  return updated;
}

function batchComplete(ids) {
  if (!agentTransactionDepth) return runAgentTransaction(() => batchComplete(ids)).value;
  const results = [];
  let skipped = 0;
  const uniqueIds = [...new Set(Array.isArray(ids) ? ids : [])];
  uniqueIds.forEach((id) => {
    const task = getTask(id);
    if (!task || task.status === 'done' || task.status === 'archived') {
      skipped++;
      return;
    }
    try {
      results.push(completeTask(id));
    } catch (e) {
      skipped++;
    }
  });
  return {
    completed: results.length,
    skipped,
    generated: results.filter((result) => result.next).map((result) => result.next)
  };
}

function batchDelete(ids) {
  ids.forEach((id) => {
    try { deleteTask(id); } catch (e) { /* skip */ }
  });
  saveTasks();
  return { ok: true, count: ids.length };
}

/* ---------- 排序 ---------- */
function reorderTasks(orderedIds) {
  const orderMap = {};
  orderedIds.forEach((id, idx) => { orderMap[id] = idx; });
  tasks.forEach((t) => {
    if (orderMap[t.id] !== undefined) t.order = orderMap[t.id];
  });
  saveTasks();
  return getAllTasks();
}

/* ---------- 重复待办：完成时生成下一次 ---------- */
function nextDueForRepeat(repeat, due) {
  if (!repeat || !due) return null;
  const d = new Date(due.replace(' ', 'T') + ':00');
  if (isNaN(d.getTime())) return null;
  const day = d.getDate();
  if (repeat === 'daily') d.setDate(day + 1);
  else if (repeat === 'weekly') d.setDate(day + 7);
  else if (repeat === 'monthly') {
    // 1 月 31 日 + 1 月不能被 JS 的 setMonth 滚到 3 月，按目标月最后一天收敛
    d.setDate(1);
    d.setMonth(d.getMonth() + 1);
    const lastDay = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    d.setDate(Math.min(day, lastDay));
  }
  const pad = (n) => (n < 10 ? '0' + n : '' + n);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * 完成待办：若为重复待办，自动生成下一次待办
 * 返回 { task, next } next 为生成的下一次待办（可能为 null）
 */
function findRepeatSuccessor(t, nextDue) {
  // 已软删除的后继不再算有效链路：用户删掉下一次后，本次完成应重新生成，而不是让重复链断掉
  const alive = (candidate) => candidate && !candidate._deleted;
  if (t.repeatNextId != null) {
    const linked = tasks.find((candidate) => candidate.id === t.repeatNextId && alive(candidate));
    if (linked) return linked;
  }
  const linked = tasks.find((candidate) => candidate.repeatSourceId === t.id && alive(candidate));
  if (linked) return linked;
  if (!nextDue) return null;
  // 兼容升级前已经生成、但尚未写入链路字段的后继待办。
  return tasks.find((candidate) =>
    alive(candidate) &&
    candidate.id !== t.id &&
    candidate.title === t.title &&
    candidate.due === nextDue &&
    candidate.repeat === t.repeat &&
    (candidate.project || '') === (t.project || '')
  ) || null;
}

function completeTaskRecord(t) {
  const wasDone = t.status === 'done';
  const nextDue = nextDueForRepeat(t.repeat, t.due);
  let successor = findRepeatSuccessor(t, nextDue);
  if (successor) {
    t.repeatNextId = successor.id;
    if (successor.repeatSourceId == null) successor.repeatSourceId = t.id;
  }
  if (wasDone) {
    return { task: t, next: successor && !successor._deleted ? successor : null, alreadyDone: true };
  }
  appendWorklogEvent('task_done', { taskId: t.id, title: t.title });
  t.status = 'done';
  t.completedAt = Date.now();
  if (!successor && nextDue) {
    successor = createTaskRecord({
      title: t.title,
      desc: t.desc,
      pri: t.pri,
      due: nextDue,
      tags: t.tags,
      project: t.project,
      repeat: t.repeat,
      remind: t.remind,
      estimatedMinutes: t.estimatedMinutes,
      children: t.children,
      repeatSourceId: t.id
    });
    t.repeatNextId = successor.id;
  }
  return { task: t, next: successor && !successor._deleted ? successor : null, alreadyDone: false };
}

function completeTask(id) {
  if (!agentTransactionDepth) return runAgentTransaction(() => completeTask(id)).value;
  const t = getTask(id);
  if (!t) throw new Error('待办不存在');
  const result = completeTaskRecord(t);
  saveTasks();
  return result;
}

function saveAndCompleteTask(id, data) {
  if (!agentTransactionDepth) return runAgentTransaction(() => saveAndCompleteTask(id, data)).value;
  const pendingData = Object.assign({}, data, { status: 'todo' });
  let task;
  if (id == null) {
    task = createTaskRecord(pendingData);
  } else {
    task = getTask(id);
    if (!task) throw new Error('待办不存在');
    applyTaskPatch(task, pendingData);
  }
  const result = completeTaskRecord(task);
  saveTasks();
  return result;
}

/* ---------- 顺延：过期待办推迟到明天 ---------- */
function postponeTask(id, days) {
  const t = getTask(id);
  if (!t) throw new Error('待办不存在');
  if (!t.due) throw new Error('待办没有截止时间');
  const d = new Date(t.due.replace(' ', 'T') + ':00');
  d.setDate(d.getDate() + (days || 1));
  const pad = (n) => (n < 10 ? '0' + n : '' + n);
  t.due = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  saveTasks();
  return t;
}

function clearAllTasks() {
  tasks = [];
  saveTasks();
  return tasks;
}

function importTasks(list) {
  if (!Array.isArray(list)) throw new Error('导入数据格式不正确');
  const imported = [];
  list.forEach((raw) => {
    if (!raw || !raw.title) return;
    const t = {
      id: nextId(),
      title: String(raw.title).trim(),
      desc: String(raw.desc || '').trim(),
      pri: [1, 2, 3, 4].includes(Number(raw.pri)) ? Number(raw.pri) : 2,
      due: raw.due || null,
      tags: Array.isArray(raw.tags) ? raw.tags.slice(0, 5) : [],
      project: String(raw.project || ''),
      status: ['todo', 'doing', 'done', 'archived'].includes(raw.status) ? raw.status : 'todo',
      repeat: ['', 'daily', 'weekly', 'monthly'].includes(raw.repeat) ? raw.repeat : '',
      remind: [0, 10, 30, 60].includes(Number(raw.remind)) ? Number(raw.remind) : 30,
      estimatedMinutes: normalizeEstimatedMinutes(raw.estimatedMinutes),
      children: Array.isArray(raw.children) ? raw.children : [],
      workLogs: normalizeWorkLogs(raw.workLogs),
      completedAt: raw.completedAt || null,
      order: raw.order != null ? Number(raw.order) : Date.now(),
      createdAt: raw.createdAt || Date.now(),
      updatedAt: raw.updatedAt || raw.createdAt || Date.now()
    };
    tasks.push(t);
    imported.push(t);
  });
  saveTasks();
  return imported;
}

function resetTasks() {
  tasks = seedTasks();
  seq = 100;
  tasks.forEach((t) => { if (t.id > seq) seq = t.id; });
  tasks = tasks.map((task) => Object.assign({}, task, { estimatedMinutes: null, workLogs: [], updatedAt: task.createdAt || Date.now() }));
  saveTasks();
  return tasks;
}

/* ---------- 设置 ---------- */
function getSettings() {
  return Object.assign({}, settings, { workHours: normalizeWorkHours(settings.workHours) });
}

function updateSettings(patch) {
  const next = Object.assign({}, settings, patch);
  if (patch && patch.workHours) next.workHours = normalizeWorkHours(patch.workHours);
  if (patch && patch.mcpEnabled !== undefined) next.mcpEnabled = !!patch.mcpEnabled;
  settings = next;
  saveSettings();
  return getSettings();
}

function saveSettings() {
  writeJson(SETTINGS_FILE, settings);
}

/* ---------- 聊天记录 ---------- */
function getChatLog() {
  return chatLog;
}

function appendChat(entry) {
  appendChatEntries([entry]);
  return entry;
}

function appendChatEntries(entries) {
  const additions = Array.isArray(entries) ? entries.filter((entry) => entry && typeof entry === 'object') : [];
  if (!additions.length) return [];
  const next = [...chatLog, ...additions].slice(-500);
  writeJson(CHAT_FILE, next);
  chatLog = next;
  return additions;
}

function clearChat() {
  chatLog = [];
  writeJson(CHAT_FILE, []);
  clearAgentState();
  return chatLog;
}

/* ---------- Agent 会话状态 ---------- */
function normalizeAgentState(value) {
  const state = value && typeof value === 'object' ? value : {};
  const normalizeReference = (entry) => {
    if (!entry || typeof entry !== 'object') return null;
    const id = Number(entry.id) || null;
    if (!id) return null;
    return {
      type: entry.type === 'memo' ? 'memo' : 'task',
      id,
      title: String(entry.title || ''),
      ts: Number(entry.ts) || Date.now()
    };
  };
  const lastEntity = state.lastEntity && typeof state.lastEntity === 'object'
    ? normalizeReference(state.lastEntity)
    : null;
  const referenceKeys = new Set();
  const references = (Array.isArray(state.references) ? state.references : [])
    .map(normalizeReference)
    .filter((entry) => {
      if (!entry) return false;
      const key = `${entry.type}:${entry.id}`;
      if (referenceKeys.has(key)) return false;
      referenceKeys.add(key);
      return true;
    })
    .slice(0, 8);
  const pending = state.pending && typeof state.pending === 'object'
    ? JSON.parse(JSON.stringify(state.pending))
    : null;
  const lastCollection = state.lastCollection && typeof state.lastCollection === 'object'
    ? {
        type: state.lastCollection.type === 'memo' ? 'memo' : 'task',
        ids: Array.isArray(state.lastCollection.ids)
          ? state.lastCollection.ids.map(Number).filter(Boolean).slice(0, 20)
          : [],
        ts: Number(state.lastCollection.ts) || Date.now()
      }
    : null;
  const reportSession = normalizeReportSession(state.reportSession);
  return { lastEntity, lastCollection, references, pending, reportSession };
}

function normalizeReportSession(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const id = String(value.id || '').trim().slice(0, 120);
  const snapshot = value.snapshot && typeof value.snapshot === 'object' ? cloneData(value.snapshot) : null;
  if (!id || !snapshot || !Array.isArray(snapshot.sources)) return null;
  const serializedSnapshot = JSON.stringify(snapshot);
  if (serializedSnapshot.length > 1500000) return null;
  const preferences = value.preferences && typeof value.preferences === 'object'
    ? {
        audience: String(value.preferences.audience || '').trim().slice(0, 80),
        purpose: String(value.preferences.purpose || '').trim().slice(0, 160),
        tone: String(value.preferences.tone || '').trim().slice(0, 80),
        length: String(value.preferences.length || '').trim().slice(0, 80),
        focus: String(value.preferences.focus || '').trim().slice(0, 200),
        exclude: (Array.isArray(value.preferences.exclude) ? value.preferences.exclude : [])
          .map((item) => String(item || '').trim().slice(0, 80)).filter(Boolean).slice(0, 12)
      }
    : {};
  const report = value.report && typeof value.report === 'object' ? cloneData(value.report) : null;
  return {
    id,
    createdAt: Number(value.createdAt) || Date.now(),
    updatedAt: Number(value.updatedAt) || Date.now(),
    period: value.period === 'daily' ? 'daily' : 'weekly',
    offset: Math.max(-366, Math.min(366, Math.round(Number(value.offset) || 0))),
    preferences,
    instruction: String(value.instruction || '').trim().slice(0, 2000),
    snapshot,
    report,
    markdown: String(value.markdown || '').slice(0, 60000),
    sourceFingerprint: String(value.sourceFingerprint || snapshot.sourceFingerprint || '').slice(0, 128),
    authoredBy: value.authoredBy === 'model' ? 'model' : 'local'
  };
}

function getAgentState() {
  return JSON.parse(JSON.stringify(agentState));
}

function updateAgentState(patch) {
  agentState = normalizeAgentState(Object.assign({}, agentState, patch));
  writeJson(AGENT_STATE_FILE, agentState);
  return getAgentState();
}

function clearAgentState() {
  agentState = normalizeAgentState({});
  writeJson(AGENT_STATE_FILE, agentState);
  return getAgentState();
}

/* ---------- 备份 ---------- */
function getBackupPayload() {
  return { version: 5, tasks, memos, agentState, worklog };
}

function backup() {
  ensureDir(BACKUP_DIR);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const file = path.join(BACKUP_DIR, `tasks-${stamp}.json`);
  writeJson(file, getBackupPayload());
  // 只保留最近 14 份
  const files = fs.readdirSync(BACKUP_DIR).filter((f) => f.startsWith('tasks-')).sort();
  while (files.length > 14) {
    fs.unlinkSync(path.join(BACKUP_DIR, files.shift()));
  }
  return file;
}

/* 列出备份目录中的所有备份文件（含时间、大小） */
function listBackups() {
  ensureDir(BACKUP_DIR);
  return fs.readdirSync(BACKUP_DIR)
    .filter((f) => f.startsWith('tasks-') && f.endsWith('.json'))
    .map((f) => {
      const full = path.join(BACKUP_DIR, f);
      const stat = fs.statSync(full);
      // 从文件名解析时间戳：tasks-2026-08-19T10-30-00.json
      const m = f.match(/tasks-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})/);
      let time = '';
      if (m) time = `${m[1]} ${m[2]}:${m[3]}:${m[4]}`;
      return { name: f, path: full, size: stat.size, time };
    })
    .sort((a, b) => (a.name < b.name ? 1 : -1)); // 新的在前
}

/* 从指定备份文件恢复待办数据（覆盖当前待办） */
function restoreFromBackup(filePath) {
  if (!filePath) throw new Error('未指定备份文件');
  const raw = fs.readFileSync(filePath, 'utf-8');
  const data = JSON.parse(raw);
  const list = Array.isArray(data) ? data : (data.tasks || []);
  if (!Array.isArray(list)) throw new Error('备份文件格式不正确');
  // 恢复前先做一次当前数据备份，防止误操作丢失
  backup();
  tasks = list.map((t) => Object.assign({}, t, {
    estimatedMinutes: normalizeEstimatedMinutes(t.estimatedMinutes),
    workLogs: normalizeWorkLogs(t.workLogs),
    updatedAt: Number(t.updatedAt) || Number(t.createdAt) || Date.now()
  }));
  if (data.worklog && data.worklog.days && typeof data.worklog.days === 'object') {
    worklog = cloneData(data.worklog);
    worklog.days = Object.fromEntries(Object.entries(worklog.days).filter(([date, day]) => /^\d{4}-\d{2}-\d{2}$/.test(date) && day && Array.isArray(day.items)));
    worklog.seq = Object.values(worklog.days).reduce((max, day) => day.items.reduce((value, item) => Math.max(value, Number(item.id) || 0), max), Number(worklog.seq) || 0);
  }
  // 重新计算最大 id
  seq = 100;
  tasks.forEach((t) => { if (t.id > seq) seq = t.id; });
  // 恢复是一次性替换多个文件，必须一起提交，不能让崩溃停在“待办已恢复、记录还是旧的”中间态
  const writes = [
    { file: WORKLOG_FILE, data: worklog },
    { file: TASKS_FILE, data: tasks }
  ];
  if (!Array.isArray(data) && Array.isArray(data.memos)) {
    memoSeq = 1000;
    memos = data.memos.map(normalizeMemo);
    memos.forEach((memo) => { if (memo.id > memoSeq) memoSeq = memo.id; });
    writes.push({ file: MEMOS_FILE, data: memos });
  }
  if (!Array.isArray(data) && data.agentState) {
    agentState = normalizeAgentState(data.agentState);
  } else {
    agentState = normalizeAgentState({});
  }
  writes.push({ file: AGENT_STATE_FILE, data: agentState });
  commitFiles(writes);
  // 旧备份里的 workflow 字段已随工作流模块下线：保留在备份文件中但不再恢复（hide-don't-delete）
  return { ok: true, count: tasks.length, memoCount: getAllMemos().length };
}

/* 一键备份到外部指定文件夹（防止数据目录丢失） */
function backupToDir(dir) {
  if (!dir) throw new Error('未指定目标文件夹');
  ensureDir(dir);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const file = path.join(dir, `work-helper-backup-${stamp}.json`);
  writeJson(file, getBackupPayload());
  return file;
}

/* ---------- 导出 ---------- */
function exportJSON() {
  return JSON.stringify({ version: 3, tasks: getAllTasks(), memos: getAllMemos() }, null, 2);
}

function exportCSV() {
  const header = ['id', 'title', 'desc', 'pri', 'due', 'tags', 'project', 'status', 'repeat', 'remind', 'estimatedMinutes'];
  const rows = getAllTasks().map((t) => [
    t.id, t.title, t.desc, t.pri, t.due || '', (t.tags || []).join('|'), t.project, t.status, t.repeat, t.remind, t.estimatedMinutes || ''
  ]);
  const csv = [header, ...rows]
    .map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(','))
    .join('\n');
  return csv;
}

/* ---------- 保存 ---------- */
function saveTasks() {
  // 事务进行中不落盘：否则会把尚未提交的工作记录先写出去，崩溃后与待办状态不一致
  if (agentTransactionDepth) return;
  commitFiles([
    { file: WORKLOG_FILE, data: worklog },
    { file: TASKS_FILE, data: tasks }
  ]);
}

function saveMemos() {
  if (agentTransactionDepth) return;
  writeJson(MEMOS_FILE, memos);
}

/* ---------- 报告事实快照 ---------- */
const REPORT_MEMO_LIMIT = 30;

function reportDateRange(periodValue, offsetValue, nowValue) {
  const period = periodValue === 'daily' ? 'daily' : 'weekly';
  const offset = Math.max(-366, Math.min(366, Math.round(Number(offsetValue) || 0)));
  const now = nowValue instanceof Date ? new Date(nowValue) : new Date(nowValue || Date.now());
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  if (period === 'daily') start.setDate(start.getDate() + offset);
  else {
    const weekday = start.getDay() || 7;
    start.setDate(start.getDate() - weekday + 1 + offset * 7);
  }
  const end = new Date(start);
  end.setDate(end.getDate() + (period === 'daily' ? 1 : 7));
  const nextStart = new Date(end);
  const nextEnd = new Date(nextStart);
  nextEnd.setDate(nextEnd.getDate() + (period === 'daily' ? 1 : 7));
  return { period, offset, now, start, end, nextStart, nextEnd };
}

function reportTaskDue(task) {
  if (!task || !task.due) return null;
  const date = new Date(String(task.due).replace(' ', 'T') + ':00');
  return Number.isNaN(date.getTime()) ? null : date;
}

function reportSourceIdPart(value) {
  return String(value || '').replace(/[^a-zA-Z0-9_-]/g, '-').replace(/-+/g, '-').slice(0, 100) || 'item';
}

function buildReportSnapshot(input) {
  const source = input && typeof input === 'object' ? input : {};
  const range = reportDateRange(source.period, source.offset, source.now);
  const inRange = (value, start = range.start, end = range.end) => {
    const time = value instanceof Date ? value.getTime() : Number(value);
    return Number.isFinite(time) && time >= start.getTime() && time < end.getTime();
  };
  const dateInRange = (date, start = range.start, end = range.end) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) return false;
    const time = new Date(`${date}T00:00:00`).getTime();
    return time >= start.getTime() && time < end.getTime();
  };
  const all = tasks.filter((task) => task && !task._deleted);
  const workLogRecords = all.flatMap((task) => normalizeWorkLogs(task.workLogs)
    .filter((log) => inRange(log.createdAt))
    .map((log) => ({ task, log })));
  const loggedTasks = workLogRecords.map((entry) => entry.task);
  const completed = all.filter((task) => task.status === 'done' && inRange(task.completedAt));
  const created = all.filter((task) => inRange(task.createdAt));
  const due = all.filter((task) => {
    const value = reportTaskDue(task);
    return value && inRange(value);
  });
  const unfinished = due.filter((task) => !['done', 'archived'].includes(task.status));
  const overdue = all.filter((task) => {
    const value = reportTaskDue(task);
    return value && !['done', 'archived'].includes(task.status) && value.getTime() < range.now.getTime();
  });
  const active = all.filter((task) => task.status === 'doing');
  const nextDue = all.filter((task) => {
    const value = reportTaskDue(task);
    return value && !['done', 'archived'].includes(task.status) && inRange(value, range.nextStart, range.nextEnd);
  });
  const relevantTasks = [...new Map([...completed, ...created, ...loggedTasks, ...due, ...overdue, ...active, ...nextDue].map((task) => [task.id, task])).values()];
  const sources = [];
  const taskSourceIds = new Map();
  Object.entries(getWorklog(localDateKey(range.start), localDateKey(new Date(range.end.getTime() - 1)))).forEach(([date, day]) => {
    day.items.forEach(item => sources.push({ id: `event-${date}-${item.id}`, type: 'worklog', kind: item.type, title: item.title, detail: item.note || item.title, text: item.note || item.title, createdAt: item.at }));
  });

  relevantTasks.forEach((task) => {
    const id = `task-${reportSourceIdPart(task.id)}`;
    const children = Array.isArray(task.children) ? task.children : [];
    const completedChildren = children.filter((child) => child && child.done);
    taskSourceIds.set(task.id, id);
    sources.push({
      id,
      type: 'task',
      title: task.title,
      detail: [
        task.status === 'done' ? '已完成' : task.status === 'doing' ? '进行中' : '待办',
        task.project ? `项目：${task.project}` : '',
        task.due ? `截止：${task.due}` : '',
        task.completedAt ? `完成：${new Date(task.completedAt).toLocaleString('zh-CN')}` : '',
        task.desc ? `说明：${String(task.desc).slice(0, 500)}` : '',
        children.length ? `子待办：已完成 ${completedChildren.length}/${children.length}${completedChildren.length ? `（${completedChildren.map((child) => child.title).join('、')}）` : ''}` : '',
        task.tags && task.tags.length ? `标签：${task.tags.join('、')}` : ''
      ].filter(Boolean).join('；'),
      taskId: task.id,
      status: task.status,
      due: task.due || null,
      completedAt: task.completedAt || null,
      priority: Number(task.pri) || 0,
      description: String(task.desc || '').slice(0, 500),
      createdAt: task.createdAt || null,
      createdInPeriod: inRange(task.createdAt),
      childProgress: children.length ? {
        completed: completedChildren.length,
        total: children.length,
        completedTitles: completedChildren.map((child) => child.title).slice(0, 20),
        pendingTitles: children.filter((child) => child && !child.done).map((child) => child.title).slice(0, 20)
      } : null,
      project: task.project || '',
      tags: Array.isArray(task.tags) ? task.tags.slice(0, 20) : []
    });
  });
  const workLogSourceIds = [];
  const workLogKinds = { outcome: [], progress: [], blocker: [], decision: [], next: [] };
  workLogRecords.forEach(({ task, log }) => {
    const id = `worklog-${reportSourceIdPart(task.id)}-${reportSourceIdPart(log.id)}`;
    workLogSourceIds.push(id);
    workLogKinds[log.kind].push(id);
    sources.push({
      id,
      type: 'worklog',
      title: task.title,
      detail: log.text,
      taskId: task.id,
      kind: log.kind,
      text: log.text,
      project: task.project || '',
      tags: Array.isArray(task.tags) ? task.tags.slice(0, 20) : [],
      createdAt: log.createdAt,
      updatedAt: log.updatedAt
    });
  });

  // 备忘录是背景依据，不是成果本体：只取本期新建或改动过的，并限制条数与正文长度，
  // 避免长文本把报告写作的输出预算挤爆。
  const periodMemos = memos
    .filter((memo) => memo && !memo._deleted && (inRange(memo.createdAt) || inRange(memo.updatedAt)))
    .sort((a, b) => Number(b.updatedAt) - Number(a.updatedAt))
    .slice(0, REPORT_MEMO_LIMIT);
  const memoSourceIds = [];
  periodMemos.forEach((memo) => {
    const id = `memo-${reportSourceIdPart(memo.id)}`;
    memoSourceIds.push(id);
    sources.push({
      id,
      type: 'memo',
      title: memo.title,
      detail: String(memo.content || '').replace(/\s+/g, ' ').trim().slice(0, 600),
      tags: Array.isArray(memo.tags) ? memo.tags.slice(0, 5) : [],
      createdAt: memo.createdAt || null,
      updatedAt: memo.updatedAt || null,
      createdInPeriod: inRange(memo.createdAt),
      pinned: !!memo.pinned
    });
  });

  const idsFor = (list) => list.map((task) => taskSourceIds.get(task.id)).filter(Boolean);
  const projectMap = new Map();
  const tagMap = new Map();
  relevantTasks.forEach((task) => {
    const sourceId = taskSourceIds.get(task.id);
    const project = task.project || '未分类';
    if (!projectMap.has(project)) projectMap.set(project, { name: project, taskIds: [], sourceIds: [], completedCount: 0 });
    const projectStat = projectMap.get(project);
    projectStat.taskIds.push(task.id);
    projectStat.sourceIds.push(sourceId);
    if (completed.includes(task)) projectStat.completedCount += 1;
    (task.tags || []).forEach((tag) => {
      if (!tagMap.has(tag)) tagMap.set(tag, { name: tag, taskIds: [], sourceIds: [], completedCount: 0 });
      const tagStat = tagMap.get(tag);
      tagStat.taskIds.push(task.id);
      tagStat.sourceIds.push(sourceId);
      if (completed.includes(task)) tagStat.completedCount += 1;
    });
  });
  workLogRecords.forEach(({ task, log }) => {
    const sourceId = `worklog-${reportSourceIdPart(task.id)}-${reportSourceIdPart(log.id)}`;
    const project = task.project || '未分类';
    if (!projectMap.has(project)) projectMap.set(project, { name: project, taskIds: [], sourceIds: [], completedCount: 0 });
    const projectStat = projectMap.get(project);
    if (!projectStat.taskIds.includes(task.id)) projectStat.taskIds.push(task.id);
    if (!projectStat.sourceIds.includes(sourceId)) projectStat.sourceIds.push(sourceId);
    (task.tags || []).forEach((tag) => {
      if (!tagMap.has(tag)) tagMap.set(tag, { name: tag, taskIds: [], sourceIds: [], completedCount: 0 });
      const tagStat = tagMap.get(tag);
      if (!tagStat.taskIds.includes(task.id)) tagStat.taskIds.push(task.id);
      if (!tagStat.sourceIds.includes(sourceId)) tagStat.sourceIds.push(sourceId);
    });
  });
  const semantic = {
    period: range.period,
    offset: range.offset,
    range: { start: localDateKey(range.start), end: localDateKey(new Date(range.end.getTime() - 1)) },
    sources
  };
  const sourceFingerprint = crypto.createHash('sha256').update(JSON.stringify(semantic)).digest('hex');
  return {
    version: 1,
    generatedAt: Date.now(),
    period: range.period,
    offset: range.offset,
    range: semantic.range,
    nextRange: { start: localDateKey(range.nextStart), end: localDateKey(new Date(range.nextEnd.getTime() - 1)) },
    summary: {
      completed: { count: completed.length, sourceIds: idsFor(completed) },
      created: { count: created.length, sourceIds: idsFor(created) },
      due: { count: due.length, sourceIds: idsFor(due) },
      unfinished: { count: unfinished.length, sourceIds: idsFor(unfinished) },
      overdueRisks: { count: overdue.length, sourceIds: idsFor(overdue) },
      active: { count: active.length, sourceIds: idsFor(active) },
      nextDue: { count: nextDue.length, sourceIds: idsFor(nextDue) },
      workLogs: {
        count: workLogSourceIds.length,
        sourceIds: workLogSourceIds,
        byKind: Object.fromEntries(Object.entries(workLogKinds).map(([kind, ids]) => [kind, { count: ids.length, sourceIds: ids }]))
      },
      memos: {
        count: memoSourceIds.length,
        createdCount: periodMemos.filter((memo) => inRange(memo.createdAt)).length,
        updatedCount: periodMemos.filter((memo) => !inRange(memo.createdAt)).length,
        sourceIds: memoSourceIds
      }
    },
    projects: [...projectMap.values()].sort((a, b) => b.completedCount - a.completedCount || a.name.localeCompare(b.name, 'zh-CN')),
    tags: [...tagMap.values()].sort((a, b) => b.completedCount - a.completedCount || a.name.localeCompare(b.name, 'zh-CN')),
    sources,
    sourceFingerprint
  };
}

/* ---------- 周报生成 ---------- */
/**
 * 生成周报 Markdown
 * @param {number} weekOffset 0=本周, -1=上周, 1=下周
 * @returns {string} Markdown 周报文本
 */
function generateWeeklyReport(weekOffset) {
  const offset = Number(weekOffset) || 0;
  const now = new Date();
  // 计算本周一（周一为一周起点）
  const day = now.getDay() || 7; // 周日=7
  const monday = new Date(now);
  monday.setDate(now.getDate() - (day - 1) + offset * 7);
  monday.setHours(0, 0, 0, 0);
  const sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);
  sunday.setHours(23, 59, 59, 999);

  const pad = (n) => (n < 10 ? '0' + n : '' + n);
  const fmt = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const weekLabel = `${fmt(monday)} ~ ${fmt(sunday)}`;
  const periodName = offset === -1 ? '上周' : offset === 1 ? '下周' : '本周';
  const nextMonday = new Date(sunday);
  nextMonday.setDate(sunday.getDate() + 1);
  nextMonday.setHours(0, 0, 0, 0);
  const nextSunday = new Date(nextMonday);
  nextSunday.setDate(nextMonday.getDate() + 6);
  nextSunday.setHours(23, 59, 59, 999);

  const all = tasks.filter((t) => !t._deleted);
  const inWeek = (t) => {
    if (!t.completedAt) return false;
    const c = new Date(t.completedAt);
    return c >= monday && c <= sunday;
  };
  const dueInWeek = (t) => {
    if (!t.due) return false;
    const d = new Date(t.due.replace(' ', 'T') + ':00');
    return d >= monday && d <= sunday;
  };
  const dueInNextWeek = (t) => {
    if (!t.due) return false;
    const d = new Date(t.due.replace(' ', 'T') + ':00');
    return d >= nextMonday && d <= nextSunday;
  };

  const doneThisWeek = all.filter((t) => t.status === 'done' && inWeek(t));
  const doingNow = all.filter((t) => t.status === 'doing');
  const todoNow = all.filter((t) => t.status === 'todo');
  const dueThisWeek = all.filter((t) => t.status !== 'done' && t.status !== 'archived' && dueInWeek(t));

  // 按项目统计本周完成
  const projAcc = {};
  doneThisWeek.forEach((t) => {
    const p = t.project || '未分类';
    if (!projAcc[p]) projAcc[p] = [];
    projAcc[p].push(t);
  });

  // 按标签统计本周完成
  const tagAcc = {};
  doneThisWeek.forEach((t) => (t.tags || []).forEach((tag) => {
    if (!tagAcc[tag]) tagAcc[tag] = [];
    tagAcc[tag].push(t);
  }));

  const lines = [];
  lines.push(`# 工作周报（${weekLabel}）`);
  lines.push('');
  lines.push(`> 生成时间：${new Date().toLocaleString('zh-CN')}`);
  lines.push('');
  lines.push(`## 一、${periodName}概览`);
  lines.push('');
  lines.push(`- ✅ ${periodName}完成：**${doneThisWeek.length}** 项`);
  lines.push(`- 🔄 当前进行中：**${doingNow.length}** 项`);
  lines.push(`- 📋 当前待办：**${todoNow.length}** 项`);
  lines.push(`- ⏰ ${periodName}到期未完成：**${dueThisWeek.length}** 项`);
  lines.push('');

  lines.push(`## 二、${periodName}完成明细`);
  lines.push('');
  if (doneThisWeek.length) {
    doneThisWeek
      .slice()
      .sort((a, b) => (a.completedAt || 0) - (b.completedAt || 0))
      .forEach((t, i) => {
        const c = t.completedAt ? new Date(t.completedAt) : null;
        const dayStr = c ? `${c.getMonth() + 1}/${c.getDate()}` : '';
        const priStr = { 4: '🔴', 3: '🟠', 2: '🟡', 1: '⚪' }[t.pri] || '';
        const proj = t.project ? `（${t.project}）` : '';
        lines.push(`${i + 1}. ${priStr} ${t.title}${proj} — ${dayStr}`);
        if (t.desc) lines.push(`   - ${t.desc}`);
      });
  } else {
    lines.push(`（${periodName}暂无完成待办）`);
  }
  lines.push('');

  lines.push('## 三、按项目统计');
  lines.push('');
  if (Object.keys(projAcc).length) {
    Object.keys(projAcc)
      .sort((a, b) => projAcc[b].length - projAcc[a].length)
      .forEach((p) => {
        lines.push(`- **${p}**：完成 ${projAcc[p].length} 项`);
      });
  } else {
    lines.push('（无）');
  }
  lines.push('');

  lines.push('## 四、按标签统计');
  lines.push('');
  if (Object.keys(tagAcc).length) {
    Object.keys(tagAcc)
      .sort((a, b) => tagAcc[b].length - tagAcc[a].length)
      .forEach((tag) => {
        lines.push(`- **#${tag}**：完成 ${tagAcc[tag].length} 项`);
      });
  } else {
    lines.push('（无）');
  }
  lines.push('');

  lines.push('## 五、当前进行中');
  lines.push('');
  if (doingNow.length) {
    doingNow.forEach((t) => {
      const due = t.due ? `（截止 ${t.due}）` : '';
      lines.push(`- ${t.title}${due}`);
    });
  } else {
    lines.push('（无进行中待办）');
  }
  lines.push('');

  lines.push(`## 六、${periodName}到期未完成`);
  lines.push('');
  if (dueThisWeek.length) {
    dueThisWeek
      .slice()
      .sort((a, b) => (a.due || '').localeCompare(b.due || ''))
      .forEach((t) => {
        lines.push(`- ${t.title}（${t.due}）`);
      });
  } else {
    lines.push('（无）');
  }
  lines.push('');

  lines.push(`## 七、下一周计划建议（${fmt(nextMonday)} ~ ${fmt(nextSunday)}）`);
  lines.push('');
  const nextTodo = all.filter((t) => t.status === 'todo' && dueInNextWeek(t))
    .sort((a, b) => (a.due || '').localeCompare(b.due || ''));
  if (nextTodo.length) {
    nextTodo.slice(0, 10).forEach((t) => {
      lines.push(`- [ ] ${t.title}（${t.due}）`);
    });
  } else {
    lines.push('（暂无带截止时间的待办）');
  }
  lines.push('');

  return lines.join('\n');
}

/**
 * 生成日报 Markdown
 * @param {number} dayOffset 0=今天, -1=昨天, 1=明天
 * @returns {string} Markdown 日报文本
 */
function generateDailyReport(dayOffset) {
  const offset = Number(dayOffset) || 0;
  const now = new Date();
  const target = new Date(now);
  target.setDate(now.getDate() + offset);
  const date = localDateKey(target);
  const all = tasks.filter((t) => !t._deleted);
  const isSameDate = (value) => value && localDateKey(value) === date;
  const dueOnDate = (task) => task.due && String(task.due).startsWith(date);
  const completed = all.filter((t) => t.status === 'done' && isSameDate(t.completedAt));
  const dueTasks = all.filter((t) => t.status !== 'archived' && dueOnDate(t));
  const unfinished = dueTasks.filter((t) => t.status !== 'done');
  const overdue = all.filter((t) => t.status !== 'done' && t.status !== 'archived' && t.due && t.due < `${date} 00:00`);
  const periodName = offset === -1 ? '昨天' : offset === 1 ? '明天' : '今天';
  const lines = [];

  lines.push(`# 工作日报（${date}）`);
  lines.push('');
  lines.push(`> 生成时间：${new Date().toLocaleString('zh-CN')}`);
  lines.push('');
  lines.push(`## 一、${periodName}概览`);
  lines.push('');
  lines.push(`- ✅ 完成待办：**${completed.length}** 项`);
  lines.push(`- 📅 ${periodName}到期：**${dueTasks.length}** 项`);
  lines.push(`- ⏳ ${periodName}未完成：**${unfinished.length}** 项`);
  lines.push(`- 🔥 当前逾期：**${overdue.length}** 项`);
  lines.push('');

  lines.push(`## 二、${periodName}完成明细`);
  lines.push('');
  if (completed.length) {
    completed
      .slice()
      .sort((a, b) => (a.completedAt || 0) - (b.completedAt || 0))
      .forEach((task, index) => {
        const time = task.completedAt ? new Date(task.completedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '';
        const project = task.project ? `（${task.project}）` : '';
        lines.push(`${index + 1}. ${task.title}${project}${time ? ` — ${time}` : ''}`);
        if (task.desc) lines.push(`   - ${task.desc}`);
      });
  } else {
    lines.push(`（${periodName}暂无完成待办）`);
  }
  lines.push('');

  lines.push(`## 三、${periodName}到期待办`);
  lines.push('');
  if (dueTasks.length) {
    dueTasks.forEach((task) => lines.push(`- [${task.status === 'done' ? 'x' : ' '}] ${task.title}${task.due ? `（${task.due}）` : ''}`));
  } else {
    lines.push('（没有到期待办）');
  }
  lines.push('');

  lines.push('## 四、需要关注');
  lines.push('');
  if (unfinished.length) unfinished.forEach((task) => lines.push(`- ${task.title}${task.due ? `（截止 ${task.due}）` : ''}`));
  if (overdue.length) overdue.slice(0, 10).forEach((task) => lines.push(`- 逾期：${task.title}（${task.due}）`));
  if (!unfinished.length && !overdue.length) lines.push('（暂无需要特别关注的待办）');
  lines.push('');

  lines.push('## 五、工作复盘');
  lines.push('');
  if (completed.length) {
    lines.push(`- 今天完成 ${completed.length} 项待办。`);
    lines.push('- 可以在结束工作后简单回顾一下，为明天的安排积累素材。');
  } else {
    lines.push('（今天暂无完成待办）');
  }

  return lines.join('\n');
}

function generateReport(input) {
  const source = typeof input === 'string' ? { period: input } : (input || {});
  const period = source.period === 'daily' ? 'daily' : 'weekly';
  return (period === 'daily' ? generateDailyReport(source.offset) : generateWeeklyReport(source.offset)) + '\n\n## 工作记录\n' + (worklogMarkdown(period, source.offset) || '暂无工作记录');
}

function validWorklogDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date)) || localDateKey(new Date(`${date}T12:00:00`)) !== date) throw new Error('日期无效');
  return date;
}
function appendWorklogEvent(type, payload, date = localDateKey()) {
  validWorklogDate(date);
  const item = { id: worklog.seq = (Number(worklog.seq) || 0) + 1, type, at: Date.now(), title: String(payload.title || '').slice(0, 1000) };
  if (payload.taskId != null) item.taskId = payload.taskId;
  if (type === 'note') item.note = String(payload.note || '').trim().slice(0, 1000);
  if (!worklog.days[date]) worklog.days[date] = { items: [] };
  worklog.days[date].items.push(item);
  return item;
}
function getWorklog(start = '0000-00-00', end = '9999-99-99') {
  return cloneData(Object.fromEntries(Object.entries(worklog.days).filter(([date]) => date >= start && date <= end)));
}
function addWorklogNote(date, text) {
  validWorklogDate(date);
  if (!String(text || '').trim()) throw new Error('补充内容不能为空');
  return runAgentTransaction(() => appendWorklogEvent('note', { note: text, title: String(text).trim() }, date)).value;
}
function removeWorklogNote(date, id) {
  validWorklogDate(date);
  return runAgentTransaction(() => {
    const day = worklog.days[date];
    const item = day && day.items.find(item => item.id === Number(id) && item.type === 'note');
    if (!item) throw new Error('手动记录不存在');
    day.items = day.items.filter(entry => entry !== item);
    return { ok: true };
  }).value;
}
function worklogMarkdown(period, offset) {
  const range = reportDateRange(period, offset);
  const days = getWorklog(localDateKey(range.start), localDateKey(new Date(range.end.getTime() - 1)));
  return Object.entries(days).sort().flatMap(([date, day]) => day.items.map(item => `- ${date} ${item.type === 'task_done' ? '完成' : item.type === 'task_start' ? '开始' : '补充'}：${item.note || item.title}`)).join('\n');
}

function convertMemoToTask(id) {
  return runAgentTransaction(() => {
    const memo = getMemo(id);
    if (!memo) throw new Error('备忘录不存在');
    const task = createTask({ title: memo.title, desc: memo.content, tags: memo.tags || [] });
    deleteMemo(id);
    return task;
  });
}

module.exports = {
  getWorklog, addWorklogNote, removeWorklogNote, worklogMarkdown,
  convertMemoToTask,
  init,
  getDataDir,
  getAllTasks,
  getTask,
  createTask,
  createAdditions,
  removeCreatedAdditions,
  runAgentTransaction,
  restoreAgentTransaction,
  updateTask,
  deleteTask,
  restoreTask,
  archiveTask,
  unarchiveTask,
  hardDeleteTask,
  getDeletedTasks,
  purgeTask,
  emptyTrash,
  batchUpdate,
  batchComplete,
  batchDelete,
  reorderTasks,
  completeTask,
  saveAndCompleteTask,
  addTaskWorkLog,
  updateTaskWorkLog,
  removeTaskWorkLog,
  postponeTask,
  clearAllTasks,
  importTasks,
  resetTasks,
  getAllMemos,
  getMemo,
  createMemo,
  updateMemo,
  deleteMemo,
  getDeletedMemos,
  restoreMemo,
  purgeMemo,
  emptyMemoTrash,
  batchUpdateMemos,
  batchDeleteMemos,
  batchRestoreMemos,
  importMemos,
  getSettings,
  updateSettings,
  getChatLog,
  appendChat,
  appendChatEntries,
  clearChat,
  getAgentState,
  updateAgentState,
  clearAgentState,
  backup,
  listBackups,
  restoreFromBackup,
  backupToDir,
  exportJSON,
  exportCSV,
  buildReportSnapshot,
  generateWeeklyReport,
  generateDailyReport,
  generateReport
};
