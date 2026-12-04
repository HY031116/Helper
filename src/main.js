'use strict';

/**
 * 主进程入口
 * 职责：窗口管理、系统托盘、系统通知、全局快捷键、提醒引擎、IPC
 */

const { app, BrowserWindow, Tray, Menu, Notification, globalShortcut, ipcMain, nativeImage, screen, dialog, shell, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const runCommand = promisify(execFile);

app.setName('工作台助手');

const isolatedDataArg = process.argv.find((arg) => arg.startsWith('--work-helper-data-dir='));
if (isolatedDataArg) {
  const isolatedRoot = path.resolve(isolatedDataArg.slice('--work-helper-data-dir='.length));
  fs.mkdirSync(isolatedRoot, { recursive: true });
  app.setPath('userData', isolatedRoot);
  process.env.WORK_HELPER_DATA_DIR = path.join(isolatedRoot, 'data');
} else {
  // 显示名称可以本地化，但生产数据目录必须保持稳定，避免改名后读取到一套空数据。
  app.setPath('userData', path.join(app.getPath('appData'), 'work-helper'));
}

const store = require('./main/store');
const ai = require('./main/ai');
const feedback = require('./main/feedback');
const updater = require('./main/update');
const { RequestCoordinator } = require('./main/agent/request-coordinator');
const { createMcpBridge } = require('./mcp/bridge');
const { version: APP_VERSION } = require('../package.json');

const APP_ICON_PATH = path.join(__dirname, 'assets', 'app-icon-256.png');
const TRAY_ICON_PATH = path.join(__dirname, 'assets', 'app-icon-32.png');

/* ---------- 全局状态 ---------- */
let mainWindow = null;
let petWindow = null;
let petPanelWindow = null;
let tray = null;
let isQuitting = false;
let reminderTimer = null;
let remindedTaskIds = new Set();

const isDev = process.argv.includes('--dev');
const PET_WINDOW_SIZE = Object.freeze({ width: 160, height: 268 });
const PET_PANEL_SIZE = Object.freeze({ width: 360, height: 500 });
const PET_WINDOW_MARGIN = 8;

/* ---------- 窗口创建 ---------- */
function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: '工作台助手',
    icon: APP_ICON_PATH,
    frame: false, // 无原生标题栏，使用自定义标题栏（避免双份窗口管理按钮）
    // 按当前主题设置底色，避免 CSS 生效前闪一帧浅灰
    backgroundColor: ({ dark: '#12171B', mono: '#FAFAFA', glass: '#EDF2FC' })[store.getSettings().theme] || '#ECEEEF',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  mainWindow.webContents.on('context-menu', (event, params) => {
    const template = params.isEditable
      ? [
          { label: '撤销', role: 'undo' },
          { type: 'separator' },
          { label: '剪切', role: 'cut' },
          { label: '复制', role: 'copy' },
          { label: '粘贴', role: 'paste' },
          { type: 'separator' },
          { label: '全选', role: 'selectAll' }
        ]
      : params.selectionText
        ? [{ label: '复制', role: 'copy' }, { label: '全选', role: 'selectAll' }]
        : [];
    if (template.length) Menu.buildFromTemplate(template).popup({ window: mainWindow });
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  mainWindow.on('close', (e) => {
    // 关闭按钮 = 最小化到托盘（除非真正退出）
    if (!isQuitting) {
      e.preventDefault();
      mainWindow.hide();
    }
  });

  // 最大化状态同步到渲染进程（更新标题栏按钮图标）
  mainWindow.on('maximize', () => {
    mainWindow.webContents.send('window:maximized', true);
  });
  mainWindow.on('unmaximize', () => {
    mainWindow.webContents.send('window:maximized', false);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function createPetWindow() {
  let { workArea } = screen.getPrimaryDisplay();
  const winW = PET_WINDOW_SIZE.width;
  const winH = PET_WINDOW_SIZE.height;
  const saved = store.getSettings().petPosition;
  // 默认放在右下区域，但之后不再强制吸附边角。
  let x = workArea.x + workArea.width - winW - 24;
  let y = workArea.y + workArea.height - winH - 24;
  // 旧版窗口高 468px；迁移时保留桌宠本体在屏幕上的纵向位置。
  if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
    workArea = screen.getDisplayNearestPoint({ x: saved.x, y: saved.y }).workArea;
    const migratedY = saved.version === 2 ? saved.y : saved.y + 468 - winH;
    const cx = Math.max(workArea.x, Math.min(workArea.x + workArea.width - winW, saved.x));
    const cy = Math.max(workArea.y, Math.min(workArea.y + workArea.height - winH, migratedY));
    x = cx;
    y = cy;
  }

  petWindow = new BrowserWindow({
    width: winW,
    height: winH,
    x,
    y,
    title: '桌宠',
    frame: false,
    transparent: true,
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    icon: APP_ICON_PATH,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  petWindow.loadFile(path.join(__dirname, 'renderer', 'pet', 'pet.html'));
  petWindow.setAlwaysOnTop(true, 'screen-saver');
  petWindow.setIgnoreMouseEvents(true, { forward: true });
  // 根据设置决定是否显示桌宠
  if (store.getSettings().petEnabled === false) {
    petWindow.hide();
  }

  petWindow.on('closed', () => {
    if (petPanelWindow && !petPanelWindow.isDestroyed()) petPanelWindow.close();
    petWindow = null;
  });
}

function placePetPanel() {
  if (!petWindow || petWindow.isDestroyed() || !petPanelWindow || petPanelWindow.isDestroyed()) return;
  const petBounds = petWindow.getBounds();
  const display = screen.getDisplayNearestPoint({
    x: petBounds.x + Math.floor(petBounds.width / 2),
    y: petBounds.y + Math.floor(petBounds.height / 2)
  });
  const area = display.workArea;
  const gap = 10;
  const rightX = petBounds.x + petBounds.width + gap;
  const leftX = petBounds.x - PET_PANEL_SIZE.width - gap;
  const roomRight = area.x + area.width - rightX;
  const roomLeft = petBounds.x - gap - area.x;
  const preferredX = roomRight >= PET_PANEL_SIZE.width || roomRight >= roomLeft ? rightX : leftX;
  const x = Math.max(area.x + PET_WINDOW_MARGIN, Math.min(
    area.x + area.width - PET_PANEL_SIZE.width - PET_WINDOW_MARGIN,
    preferredX
  ));
  const centeredY = petBounds.y + Math.floor((petBounds.height - PET_PANEL_SIZE.height) / 2);
  const y = Math.max(area.y + PET_WINDOW_MARGIN, Math.min(
    area.y + area.height - PET_PANEL_SIZE.height - PET_WINDOW_MARGIN,
    centeredY
  ));
  petPanelWindow.setPosition(Math.round(x), Math.round(y), false);
}

function createPetPanelWindow() {
  petPanelWindow = new BrowserWindow({
    width: PET_PANEL_SIZE.width,
    height: PET_PANEL_SIZE.height,
    show: false,
    title: '桌宠助手',
    frame: false,
    transparent: true,
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: true,
    icon: APP_ICON_PATH,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  petPanelWindow.loadFile(path.join(__dirname, 'renderer', 'pet', 'panel.html'));
  petPanelWindow.setAlwaysOnTop(true, 'floating');
  petPanelWindow.on('closed', () => {
    petPanelWindow = null;
  });
}

function hidePetPanel() {
  if (petPanelWindow && !petPanelWindow.isDestroyed()) petPanelWindow.hide();
}

function closePetPanelAndRestoreFocus() {
  hidePetPanel();
  // 面板是独立窗口，隐藏后必须把键盘焦点交还给桌宠本体
  if (petWindow && !petWindow.isDestroyed() && petWindow.isVisible()) petWindow.focus();
}

function clampPetPosition(pos) {
  // 用桌宠中心点判断所属显示器，与 placePetPanel 一致；左上角判断会在跨屏边缘钳回主屏
  const point = {
    x: (Number.isFinite(pos?.x) ? Math.round(pos.x) : 0) + PET_WINDOW_SIZE.width / 2,
    y: (Number.isFinite(pos?.y) ? Math.round(pos.y) : 0) + PET_WINDOW_SIZE.height / 2
  };
  const display = screen.getDisplayNearestPoint(point);
  const area = display.workArea;
  return {
    x: Math.max(area.x, Math.min(area.x + area.width - PET_WINDOW_SIZE.width, point.x - PET_WINDOW_SIZE.width / 2)),
    y: Math.max(area.y, Math.min(area.y + area.height - PET_WINDOW_SIZE.height, point.y - PET_WINDOW_SIZE.height / 2))
  };
}

function ensurePetVisible() {
  if (!petWindow || petWindow.isDestroyed()) return;
  const [x, y] = petWindow.getPosition();
  const next = clampPetPosition({ x, y });
  petWindow.setPosition(next.x, next.y, false);
  store.updateSettings({ petPosition: { ...next, version: 2 } });
  if (petPanelWindow?.isVisible()) placePetPanel();
}

/* ---------- 托盘 ---------- */
function createTray() {
  const icon = nativeImage.createFromPath(TRAY_ICON_PATH);
  if (icon.isEmpty()) throw new Error(`托盘图标无法读取：${TRAY_ICON_PATH}`);
  tray = new Tray(icon);
  tray.setToolTip('工作台助手');

  const menu = Menu.buildFromTemplate([
    { label: '打开工作台', click: () => showMainWindow() },
    { label: '新建待办', click: () => sendToMain('app:new-task') },
    { type: 'separator' },
    { label: '今日视图', click: () => sendToMain('app:switch-view', 'today') },
    { label: '清单', click: () => sendToMain('app:switch-view', 'list') },
    { label: '回收站', click: () => sendToMain('app:switch-view', 'trash') },
    { type: 'separator' },
    { label: '静音提醒', type: 'checkbox', checked: false, click: (item) => { store.updateSettings({ notify: !item.checked }); } },
    { type: 'separator' },
    { label: '退出', click: () => { isQuitting = true; app.quit(); } }
  ]);
  tray.setContextMenu(menu);
  tray.on('click', () => showMainWindow());
}

function showMainWindow() {
  if (!mainWindow) {
    createMainWindow();
    mainWindow.once('ready-to-show', () => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.focus();
    });
    return;
  }
  mainWindow.show();
  mainWindow.focus();
}

function sendWhenReady(target, channel, payload) {
  if (!target || target.isDestroyed()) return;
  const send = () => {
    if (!target.isDestroyed()) target.webContents.send(channel, payload);
  };
  if (target.webContents.isLoadingMainFrame()) target.webContents.once('did-finish-load', send);
  else send();
}

function sendToMain(channel, payload) {
  showMainWindow();
  sendWhenReady(mainWindow, channel, payload);
}

/* ---------- 全局快捷键 ---------- */
function registerShortcuts() {
  const s = store.getSettings().shortcuts || {};
  globalShortcut.unregisterAll();
  try {
    globalShortcut.register(s.ai || 'CommandOrControl+J', () => {
      sendToMain('app:focus-ai');
    });
    globalShortcut.register(s.newTask || 'CommandOrControl+N', () => {
      sendToMain('app:new-task');
    });
    globalShortcut.register(s.today || 'CommandOrControl+1', () => {
      sendToMain('app:switch-view', 'today');
    });
  } catch (e) {
    console.error('[main] 快捷键注册失败:', e.message);
  }
}

/* ---------- 开机自启 ---------- */
function applyAutoStart() {
  try {
    app.setLoginItemSettings({
      openAtLogin: !!store.getSettings().autoStart,
      openAsHidden: true
    });
  } catch (e) {
    console.error('[main] 设置开机自启失败:', e.message);
  }
}

/* ---------- 提醒引擎 ---------- */
function checkReminders() {
  if (!store.getSettings().notify) return;
  const now = new Date();
  const tasks = store.getAllTasks();
  tasks.forEach((t) => {
    if (!t.due || t.status === 'done' || t.status === 'archived') return;
    const dueDate = new Date(t.due.replace(' ', 'T') + ':00');
    if (isNaN(dueDate.getTime())) return; // 旧数据里格式异常的 due 不应触发提醒
    const remindMs = (t.remind || 0) * 60000;
    const triggerAt = dueDate.getTime() - remindMs;
    // 远超 24 小时的过期提醒不再补发，避免每次启动都用陈年待办刷通知
    if (now.getTime() - triggerAt > 24 * 60 * 60 * 1000) return;
    // 若提醒时间已过（待办被顺延/修改后 due 在未来），清除已提醒标记，允许再次提醒
    if (triggerAt > now.getTime()) {
      remindedTaskIds.delete(t.id);
      return;
    }
    if (remindedTaskIds.has(t.id)) return;
    remindedTaskIds.add(t.id);
    // 通知主窗口（桌宠气泡）
    sendWhenReady(mainWindow, 'app:reminder', { id: t.id, title: t.title, due: t.due });
    sendWhenReady(petWindow, 'pet:remind', { id: t.id, title: t.title, due: t.due });
    sendWhenReady(petPanelWindow, 'pet:remind', { id: t.id, title: t.title, due: t.due });
    // 系统通知
    if (Notification.isSupported()) {
      const n = new Notification({
        title: '待办提醒',
        body: `${t.title}${t.due ? ' · ' + t.due : ''}`,
        icon: APP_ICON_PATH,
        silent: false
      });
      n.on('click', () => sendToMain('app:open-task', { id: t.id }));
      n.show();
    }
  });
}

function startReminderEngine() {
  checkReminders();
  reminderTimer = setInterval(checkReminders, 60000); // 每分钟轮询
}

function persistAiExchange(userText, result) {
  const ts = Date.now();
  try {
    store.appendChatEntries([
      { role: 'user', text: userText, ts },
      { role: 'ai', text: result.message, ts: ts + 1 }
    ]);
    return result;
  } catch (error) {
    console.error('[assistant] chat persistence failed:', error.message);
    return Object.assign({}, result, {
      chatPersisted: false,
      historyNotice: '操作结果已返回，但本轮对话未能写入历史记录。不会自动重试操作。'
    });
  }
}

function sanitizeSessionHistory(input) {
  if (!Array.isArray(input)) return null;
  return input
    .filter((entry) => entry && (entry.role === 'user' || entry.role === 'assistant') &&
      typeof entry.content === 'string' && entry.content.trim())
    .map((entry) => ({ role: entry.role, content: entry.content.trim().slice(0, 800) }))
    .slice(-12);
}

// 待办数据变更后同步桌宠与面板：workflow:changed 已随工作流下线，改为复用 tasks:changed。
function syncPetTasksChanged() {
  for (const win of [petWindow, petPanelWindow]) {
    if (win && !win.isDestroyed()) win.webContents.send('tasks:changed');
  }
}

function runTaskMutation(operation) {
  const result = operation();
  syncPetTasksChanged();
  return result;
}

const AGENT_MUTATION_RESULT_TYPES = new Set([
  'complete', 'delete', 'update'
]);

function syncPetAfterAgentResult(result) {
  if (result && AGENT_MUTATION_RESULT_TYPES.has(result.type)) syncPetTasksChanged();
  return result;
}

/* ---------- MCP 服务：供本机其他 AI agent 调用 ---------- */
function broadcastMcpMutation(intent) {
  const name = String(intent || '');
  syncPetTasksChanged();
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const crossType = ['undo', 'batch', 'memo_to_task'].includes(name);
  const memoOnly = name.startsWith('memo_') && !crossType;
  if (!memoOnly) mainWindow.webContents.send('tasks:changed');
  if (name.startsWith('memo_') || crossType) mainWindow.webContents.send('memos:changed');
}

const mcpBridge = createMcpBridge({
  version: APP_VERSION,
  dataDir: store.getDataDir(),
  execPath: process.execPath,
  proxyPath: path.join(__dirname, 'mcp', 'stdio-proxy.js'),
  // 外部入口不写应用会话状态、不隐式选目标，破坏性操作仍走 handler 的确认返回。
  executeTool: (intent, params) => ai.executeExternalTool(intent, params),
  undoTool: (undo) => ai.undoAction(undo),
  onMutation: broadcastMcpMutation,
  logger: { warn: (...args) => console.warn(...args), error: (...args) => console.error(...args) }
});

function getMcpStatus() {
  return Object.assign({}, mcpBridge.status(), { enabled: !!store.getSettings().mcpEnabled });
}

async function syncMcpService(enabled) {
  if (enabled) {
    try {
      await mcpBridge.start();
    } catch (error) {
      // 启动失败时保留开关状态并暴露 lastError，设置页不会假装已开启。
      console.error('[mcp] 启动失败:', error && error.message);
    }
  } else {
    await mcpBridge.stop();
  }
  return getMcpStatus();
}

const aiRequestCoordinator = new RequestCoordinator({ ttlMs: 5 * 60 * 1000, maxCompleted: 100 });
const taskActionPreviews = new Map();
const TASK_ACTION_PREVIEW_TTL = 10 * 60 * 1000;

function taskActionPreviewKey(senderId, previewId) {
  return `${senderId}:${previewId}`;
}

function rememberTaskActionPreview(senderId, preview) {
  const now = Date.now();
  for (const [key, item] of taskActionPreviews) {
    if (now - item.createdAt > TASK_ACTION_PREVIEW_TTL) taskActionPreviews.delete(key);
  }
  const previewId = `task-action-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  taskActionPreviews.set(taskActionPreviewKey(senderId, previewId), Object.assign({}, preview.action, { createdAt: Date.now(), previewId, applying: false }));
  return previewId;
}

function sendAiProgress(sender, requestId, progress) {
  if (!sender || sender.isDestroyed()) return;
  sender.send('ai:progress', Object.assign({ requestId }, progress));
}

/* ---------- 反馈诊断 ---------- */
function collectDiagnostics() {
  return feedback.buildDiagnostics({
    version: APP_VERSION,
    electron: process.versions.electron || '',
    node: process.versions.node,
    chrome: process.versions.chrome || '',
    platform: process.platform,
    arch: process.arch,
    os: os.release(),
    locale: Intl.DateTimeFormat().resolvedOptions().locale || '',
    settings: store.getSettings(),
    taskCount: store.getAllTasks().length,
    memoCount: store.getAllMemos().length,
    backupCount: store.listBackups().length,
    generatedAt: new Date().toISOString()
  });
}

/* ---------- 自动更新 ---------- */
let cachedUpdate = null;
let updateBusy = false;

function updateHeaders() {
  return { 'User-Agent': `WorkHelper/${APP_VERSION}`, Accept: 'application/vnd.github+json' };
}

function reportUpdateProgress(stage, message) {
  sendWhenReady(mainWindow, 'app:update-progress', { stage, message });
}

async function checkForUpdate() {
  const response = await fetch(updater.API_URL, { headers: updateHeaders() });
  if (!response.ok) throw new Error(`GitHub 返回 ${response.status}`);
  const info = updater.parseRelease(await response.json());
  if (!info) throw new Error('未找到可用的 Windows 发布包');
  cachedUpdate = Object.assign({}, info, {
    current: APP_VERSION,
    updateAvailable: updater.isNewer(APP_VERSION, info.version),
    checkedAt: Date.now()
  });
  return cachedUpdate;
}

async function downloadFile(url, destination) {
  const response = await fetch(url, { headers: updateHeaders() });
  if (!response.ok) throw new Error(`下载失败（${response.status}）`);
  await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(destination));
}

async function installUpdate() {
  if (updateBusy) throw new Error('已有更新任务正在进行');
  if (!cachedUpdate || !cachedUpdate.updateAvailable) throw new Error('请先检查到可用更新');
  if (process.platform !== 'win32') throw new Error('当前平台不支持自动替换便携包');
  updateBusy = true;
  const workDir = path.join(os.tmpdir(), `work-helper-update-${Date.now()}`);
  try {
    fs.mkdirSync(workDir, { recursive: true });
    reportUpdateProgress('downloading', '正在下载新版本…');
    const zipPath = path.join(workDir, cachedUpdate.zipName);
    await downloadFile(cachedUpdate.zipUrl, zipPath);

    reportUpdateProgress('verifying', '正在校验文件完整性…');
    const sumsResponse = await fetch(cachedUpdate.sumsUrl, { headers: updateHeaders() });
    if (!sumsResponse.ok) throw new Error(`校验文件下载失败（${sumsResponse.status}）`);
    const expected = updater.checksumFor(await sumsResponse.text(), cachedUpdate.zipName);
    if (!expected || !updater.sha256Matches(fs.readFileSync(zipPath), expected)) {
      throw new Error('SHA256 校验失败，已停止安装');
    }

    // 解压到现有版本目录的同级新目录，不覆盖正在运行的程序，也不触碰数据目录
    const releasesRoot = path.dirname(path.dirname(process.execPath));
    const targetDir = path.join(releasesRoot, `WorkHelper-${cachedUpdate.version}-win-x64`);
    if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
    reportUpdateProgress('extracting', '正在安装新版本…');
    const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;
    await runCommand('powershell', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
      `Expand-Archive -LiteralPath ${quote(zipPath)} -DestinationPath ${quote(targetDir)} -Force`
    ]);
    const newExe = path.join(targetDir, 'WorkHelper.exe');
    if (!fs.existsSync(newExe)) throw new Error('新版本程序文件不完整');

    reportUpdateProgress('restarting', '安装完成，正在重启…');
    app.relaunch({ execPath: newExe });
    setTimeout(() => app.exit(0), 150);
    return { ok: true, version: cachedUpdate.version };
  } finally {
    updateBusy = false;
  }
}

function scheduleAutoUpdateCheck() {
  if (!store.getSettings().autoCheckUpdates) return;
  setTimeout(async () => {
    try {
      const result = await checkForUpdate();
      if (result.updateAvailable) {
        sendWhenReady(mainWindow, 'app:update-available', { version: result.version, notes: result.notes });
        if (Notification.isSupported()) {
          const notice = new Notification({ title: '发现新版本', body: `WorkHelper ${result.version} 可更新，请在设置中查看`, icon: APP_ICON_PATH });
          notice.on('click', () => sendToMain('app:switch-view', 'settings'));
          notice.show();
        }
      }
    } catch (error) {
      console.error('[update] 自动检查失败:', error.message);
    }
  }, 5000);
}

/* ---------- IPC ---------- */
function registerIpc() {
  // 待办
  ipcMain.handle('tasks:getAll', () => store.getAllTasks());
  ipcMain.handle('tasks:create', (e, data) => runTaskMutation(() => store.createTask(data)));
  ipcMain.handle('tasks:update', (e, id, patch) => runTaskMutation(() => store.updateTask(id, patch)));
  ipcMain.handle('tasks:delete', (e, id) => runTaskMutation(() => store.deleteTask(id)));
  ipcMain.handle('tasks:restore', (e, id) => runTaskMutation(() => store.restoreTask(id)));
  ipcMain.handle('tasks:archive', (e, id) => runTaskMutation(() => store.archiveTask(id)));
  ipcMain.handle('tasks:unarchive', (e, id) => runTaskMutation(() => store.unarchiveTask(id)));
  ipcMain.handle('tasks:reset', () => runTaskMutation(() => store.resetTasks()));
  ipcMain.handle('tasks:clearAll', () => runTaskMutation(() => store.clearAllTasks()));
  ipcMain.handle('tasks:import', (e, list) => runTaskMutation(() => store.importTasks(list)));
  ipcMain.handle('tasks:complete', (e, id) => runTaskMutation(() => store.completeTask(id)));
  ipcMain.handle('tasks:saveAndComplete', (e, id, data) => runTaskMutation(() => store.saveAndCompleteTask(id, data)));
  ipcMain.handle('tasks:addWorkLog', (e, taskId, input) => store.addTaskWorkLog(taskId, input));
  ipcMain.handle('tasks:updateWorkLog', (e, taskId, logId, patch) => store.updateTaskWorkLog(taskId, logId, patch));
  ipcMain.handle('tasks:removeWorkLog', (e, taskId, logId) => store.removeTaskWorkLog(taskId, logId));
  ipcMain.handle('tasks:postpone', (e, id, days) => runTaskMutation(() => store.postponeTask(id, days)));
  ipcMain.handle('tasks:reorder', (e, ids) => runTaskMutation(() => store.reorderTasks(ids)));
  ipcMain.handle('tasks:batchUpdate', (e, ids, patch) => runTaskMutation(() => store.batchUpdate(ids, patch)));
  ipcMain.handle('tasks:batchComplete', (e, ids) => runTaskMutation(() => store.batchComplete(ids)));
  ipcMain.handle('tasks:batchDelete', (e, ids) => runTaskMutation(() => store.batchDelete(ids)));
  ipcMain.handle('tasks:getDeleted', () => store.getDeletedTasks());
  ipcMain.handle('tasks:purge', (e, id) => store.purgeTask(id));
  ipcMain.handle('tasks:emptyTrash', () => store.emptyTrash());

  // 备忘录
  ipcMain.handle('memos:getAll', () => store.getAllMemos());
  ipcMain.handle('worklog:get', (e, start, end) => store.getWorklog(start, end));
  ipcMain.handle('worklog:addNote', (e, date, text) => store.addWorklogNote(date, text));
  ipcMain.handle('worklog:removeNote', (e, date, id) => store.removeWorklogNote(date, id));
  ipcMain.handle('memos:convert', (e, id) => store.convertMemoToTask(id));
  ipcMain.handle('memos:create', (e, data) => store.createMemo(data));
  ipcMain.handle('memos:update', (e, id, patch) => store.updateMemo(id, patch));
  ipcMain.handle('memos:delete', (e, id) => store.deleteMemo(id));
  ipcMain.handle('memos:batchUpdate', (e, ids, patch) => store.batchUpdateMemos(ids, patch));
  ipcMain.handle('memos:batchDelete', (e, ids) => store.batchDeleteMemos(ids));
  ipcMain.handle('memos:batchRestore', (e, ids) => store.batchRestoreMemos(ids));
  ipcMain.handle('memos:getDeleted', () => store.getDeletedMemos());
  ipcMain.handle('memos:restore', (e, id) => store.restoreMemo(id));
  ipcMain.handle('memos:purge', (e, id) => store.purgeMemo(id));
  ipcMain.handle('memos:emptyTrash', () => store.emptyMemoTrash());

  // 设置
  ipcMain.handle('settings:get', () => store.getSettings());
  ipcMain.handle('settings:update', async (e, patch) => {
    const s = store.updateSettings(patch);
    if (patch.shortcuts) registerShortcuts();
    if (patch.autoStart !== undefined) applyAutoStart();
    if (patch && patch.mcpEnabled !== undefined) await syncMcpService(s.mcpEnabled);
    if (patch.theme !== undefined && petWindow && !petWindow.isDestroyed()) {
      petWindow.webContents.send('pet:theme', s.theme);
    }
    if (patch.theme !== undefined && petPanelWindow && !petPanelWindow.isDestroyed()) {
      petPanelWindow.webContents.send('pet:theme', s.theme);
    }
    if (patch.petEnabled !== undefined && petWindow) {
      if (patch.petEnabled) petWindow.show();
      else {
        petWindow.hide();
        hidePetPanel();
      }
    }
    return s;
  });

  // AI
  ipcMain.handle('ai:handle', async (e, input) => {
    const payload = typeof input === 'string' ? { text: input, requestId: `legacy-${Date.now()}` } : (input || {});
    const text = String(payload.text || '').trim();
    const requestId = String(payload.requestId || `request-${Date.now()}`).slice(0, 80);
    const request = aiRequestCoordinator.begin(e.sender.id, requestId);
    if (request.status === 'completed') return request.result;
    if (request.status === 'active') {
      return { intent: 'unknown', type: 'info', duplicate: true, message: '这条请求仍在处理中，没有重复执行。' };
    }
    const { key, controller } = request;
    const history = sanitizeSessionHistory(payload.history);
    try {
      const result = syncPetAfterAgentResult(await ai.handleAuto(text, {
        signal: controller.signal,
        history,
        onProgress: (progress) => sendAiProgress(e.sender, requestId, progress)
      }));
      sendAiProgress(e.sender, requestId, { stage: 'done' });
      const persisted = persistAiExchange(text, result);
      return aiRequestCoordinator.complete(key, persisted);
    } catch (error) {
      if (controller.signal.aborted || error.code === 'AI_REQUEST_CANCELLED') {
        const result = { intent: 'cancel', type: 'cancelled', cancelled: true, message: '已停止。本次请求没有执行任何操作。' };
        sendAiProgress(e.sender, requestId, { stage: 'cancelled', message: result.message });
        const persisted = persistAiExchange(text, result);
        return aiRequestCoordinator.complete(key, persisted);
      }
      throw error;
    } finally {
      aiRequestCoordinator.release(key);
    }
  });
  ipcMain.handle('ai:cancel', (e, requestId) => {
    const cancelled = aiRequestCoordinator.cancel(e.sender.id, String(requestId || '').slice(0, 80));
    return cancelled ? { ok: true } : { ok: false, message: '请求已经结束' };
  });
  ipcMain.handle('ai:report', async (e, input) => {
    const payload = input && typeof input === 'object' ? input : {};
    const requestId = String(payload.requestId || `report-${Date.now()}`).slice(0, 80);
    const request = aiRequestCoordinator.begin(e.sender.id, requestId);
    if (request.status === 'completed') return request.result;
    if (request.status === 'active') return { type: 'error', duplicate: true, message: '报告仍在生成中，请稍候。' };
    const { key, controller } = request;
    try {
      const result = await ai.generateReport(payload, {
        signal: controller.signal,
        timeout: 150000,
        onProgress: (progress) => sendAiProgress(e.sender, requestId, progress)
      });
      return aiRequestCoordinator.complete(key, result);
    } catch (error) {
      if (controller.signal.aborted || error.code === 'AI_REQUEST_CANCELLED') {
        return aiRequestCoordinator.complete(key, { type: 'cancelled', cancelled: true, message: '报告生成已停止。' });
      }
      throw error;
    } finally {
      aiRequestCoordinator.release(key);
    }
  });
  ipcMain.handle('ai:resolve', (e, intent, params, taskId, label) => {
    const result = syncPetAfterAgentResult(ai.resolve(intent, params, taskId));
    return persistAiExchange(label, result);
  });
  ipcMain.handle('ai:test', async () => {
    return await ai.testConnection();
  });
  ipcMain.handle('ai:parse', (e, text) => {
    // 只解析不执行：供快建输入框等场景提取参数
    return ai.parse(text);
  });
  ipcMain.handle('ai:config', () => {
    const cfg = ai.getLLMConfig();
    return { ...cfg, configured: ai.isLLMConfigured() };
  });
  ipcMain.handle('ai:session', () => ai.getSessionState());
  ipcMain.handle('ai:undo', (e, undo) => {
    const result = ai.undoAction(undo);
    syncPetTasksChanged();
    return result;
  });
  ipcMain.handle('ai:previewTaskAction', async (e, input) => {
    const payload = input || {};
    const requestId = String(payload.requestId || `task-action-${Date.now()}`).slice(0, 80);
    const request = aiRequestCoordinator.begin(e.sender.id, requestId);
    if (request.status === 'completed') return request.result;
    if (request.status === 'active') return { ok: false, type: 'duplicate', message: '正在理解上一条指令，请稍候。' };
    const { key, controller } = request;
    try {
      const context = payload.context && typeof payload.context === 'object' ? {
        previousAction: payload.context.previousAction && typeof payload.context.previousAction === 'object'
          ? payload.context.previousAction
          : null,
        previousText: String(payload.context.previousText || '').slice(0, 300),
        workLogId: String(payload.context.workLogId || '').slice(0, 100),
        workLogKind: String(payload.context.workLogKind || '').slice(0, 20)
      } : null;
      const preview = await ai.previewTaskAction(Number(payload.taskId), String(payload.text || '').trim(), {
        signal: controller.signal,
        timeout: 12000,
        history: sanitizeSessionHistory(payload.history),
        onProgress: (progress) => sendAiProgress(e.sender, requestId, progress)
      }, context);
      if (preview.ok) preview.previewId = rememberTaskActionPreview(e.sender.id, preview);
      return aiRequestCoordinator.complete(key, preview);
    } finally {
      aiRequestCoordinator.release(key);
    }
  });
  ipcMain.handle('ai:applyTaskAction', (e, previewId) => {
    const key = taskActionPreviewKey(e.sender.id, String(previewId || ''));
    const preview = taskActionPreviews.get(key);
    if (!preview || Date.now() - preview.createdAt > TASK_ACTION_PREVIEW_TTL) {
      taskActionPreviews.delete(key);
      return { ok: false, type: 'error', message: '这个预览已过期，请重新输入。' };
    }
    if (preview.applying) return { ok: false, type: 'duplicate', message: '正在保存这项修改，请稍候。' };
    preview.applying = true;
    try {
      const result = ai.applyTaskAction(preview);
      if (result && result.ok !== false) {
        taskActionPreviews.delete(key);
        syncPetAfterAgentResult(result);
        // 修改来自待办对话小窗等非主窗口入口时，通知主窗口刷新待办列表
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('tasks:changed');
      }
      return result;
    } finally {
      if (taskActionPreviews.has(key)) preview.applying = false;
    }
  });
  ipcMain.handle('chat:get', () => store.getChatLog());
  ipcMain.handle('chat:clear', () => store.clearChat());

  // MCP 服务开关与连接信息（渲染端只经 window.api.mcp 访问）
  ipcMain.handle('mcp:status', () => getMcpStatus());
  ipcMain.handle('mcp:setEnabled', async (e, enabled) => {
    store.updateSettings({ mcpEnabled: !!enabled });
    return syncMcpService(!!enabled);
  });
  ipcMain.handle('mcp:rotateToken', async () => {
    await mcpBridge.rotateToken();
    return getMcpStatus();
  });

  // 数据
  ipcMain.handle('data:exportJSON', () => store.exportJSON());
  ipcMain.handle('data:exportCSV', () => store.exportCSV());
  ipcMain.handle('data:backup', () => store.backup());
  ipcMain.handle('data:getDir', () => store.getDataDir());
  ipcMain.handle('data:openDir', async () => {
    const error = await shell.openPath(store.getDataDir());
    if (error) throw new Error(error);
    return { ok: true };
  });
  ipcMain.handle('data:listBackups', () => store.listBackups());
  ipcMain.handle('data:restoreBackup', (e, filePath) => store.restoreFromBackup(filePath));
  ipcMain.handle('data:backupToDir', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择备份保存文件夹',
      properties: ['openDirectory', 'createDirectory']
    });
    if (res.canceled || !res.filePaths.length) return { ok: false };
    try {
      const file = store.backupToDir(res.filePaths[0]);
      return { ok: true, file };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  ipcMain.handle('data:pickBackupFile', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择要恢复的备份文件',
      filters: [{ name: 'JSON 备份', extensions: ['json'] }],
      properties: ['openFile']
    });
    if (res.canceled || !res.filePaths.length) return { ok: false };
    return { ok: true, file: res.filePaths[0] };
  });
  ipcMain.handle('data:weeklyReport', (e, weekOffset) => store.generateReport({ period: 'weekly', offset: weekOffset }));
  ipcMain.handle('data:dailyReport', (e, dayOffset) => store.generateReport({ period: 'daily', offset: dayOffset }));
  ipcMain.handle('data:report', (e, input) => store.generateReport(input));

  // 反馈：只读本机信息，不自动发送。内容由 feedback.js 白名单生成。
  ipcMain.handle('feedback:getDiagnostics', () => collectDiagnostics());
  ipcMain.handle('feedback:buildText', () => feedback.buildFeedbackText(collectDiagnostics()));
  ipcMain.handle('feedback:buildIssueLink', () => feedback.buildIssueLink(collectDiagnostics()));
  ipcMain.handle('feedback:openIssues', () => shell.openExternal(feedback.ISSUES_URL));
  ipcMain.handle('feedback:copyText', (e, text) => {
    const prepared = feedback.prepareClipboardText(text);
    if (!prepared) throw new Error('没有可复制的内容');
    clipboard.writeText(prepared);
    return { ok: true };
  });
  ipcMain.handle('feedback:saveDiagnostics', async () => {
    let downloads = '';
    try { downloads = app.getPath('downloads') || ''; } catch { downloads = ''; }
    const res = await dialog.showSaveDialog(mainWindow, {
      title: '保存诊断信息',
      defaultPath: path.join(downloads || os.homedir(), feedback.DIAG_FILE_NAME),
      filters: [{ name: 'JSON 文件', extensions: ['json'] }]
    });
    if (res.canceled || !res.filePath) return { ok: false };
    try {
      await fs.promises.writeFile(res.filePath, feedback.serializeDiagnostics(collectDiagnostics()), 'utf8');
      return { ok: true, file: res.filePath };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  // 更新：检查只读；下载安装必须经设置页按钮触发，且经过 SHA256 校验
  ipcMain.handle('update:check', async () => {
    if (updateBusy) throw new Error('已有更新任务正在进行');
    try { return await checkForUpdate(); }
    catch (error) { return { ok: false, error: error.message, current: APP_VERSION, checkedAt: Date.now() }; }
  });
  ipcMain.handle('update:status', () => cachedUpdate);
  ipcMain.handle('update:install', () => installUpdate());

  // 桌宠拖动过程中只移动窗口，结束时再持久化，避免高频写盘。
  ipcMain.handle('pet:setPosition', (e, pos) => {
    if (petWindow && pos && typeof pos.x === 'number' && typeof pos.y === 'number') {
      const next = clampPetPosition(pos);
      petWindow.setPosition(next.x, next.y, false);
      if (petPanelWindow?.isVisible()) placePetPanel();
    }
    return { ok: true };
  });
  ipcMain.handle('pet:commitPosition', () => {
    if (!petWindow) return { ok: false };
    const [x, y] = petWindow.getPosition();
    const next = clampPetPosition({ x, y });
    petWindow.setPosition(next.x, next.y, false);
    store.updateSettings({ petPosition: { ...next, version: 2 } });
    return { ok: true, ...next };
  });
  // 桌宠当前位置
  ipcMain.handle('pet:getPosition', () => {
    if (!petWindow) return null;
    const [x, y] = petWindow.getPosition();
    return { x, y };
  });
  // 桌宠菜单唤起主窗口视图
  ipcMain.handle('pet:openView', (e, view) => {
    hidePetPanel();
    if (view === 'new') {
      sendToMain('app:new-task');
    } else if (view === 'ai') {
      // AI 对话：展开 AI 面板并聚焦输入框
      sendToMain('app:focus-ai');
    } else if (['today', 'list', 'records', 'settings'].includes(view)) {
      sendToMain('app:switch-view', view);
    }
    return { ok: true };
  });
  ipcMain.handle('pet:openTask', (e, taskId) => {
    hidePetPanel();
    sendToMain('app:open-task', { id: taskId });
    return { ok: true };
  });
  ipcMain.handle('pet:togglePanel', (e, mode) => {
    if (!petPanelWindow || petPanelWindow.isDestroyed()) createPetPanelWindow();
    if (petPanelWindow.isVisible()) {
      closePetPanelAndRestoreFocus();
      sendWhenReady(petWindow, 'pet-panel:visibility', false);
      return { ok: true, visible: false };
    }
    placePetPanel();
    petPanelWindow.show();
    petPanelWindow.focus();
    sendWhenReady(petPanelWindow, 'pet-panel:shown', mode === 'chat' ? 'chat' : 'overview');
    sendWhenReady(petWindow, 'pet-panel:visibility', true);
    return { ok: true, visible: true };
  });
  ipcMain.handle('pet:showPanel', (e, mode) => {
    if (!petPanelWindow || petPanelWindow.isDestroyed()) createPetPanelWindow();
    placePetPanel();
    petPanelWindow.show();
    petPanelWindow.focus();
    sendWhenReady(petPanelWindow, 'pet-panel:shown', mode === 'chat' ? 'chat' : 'overview');
    sendWhenReady(petWindow, 'pet-panel:visibility', true);
    return { ok: true, visible: true };
  });
  ipcMain.handle('pet:closePanel', () => {
    closePetPanelAndRestoreFocus();
    if (petWindow && !petWindow.isDestroyed()) petWindow.webContents.send('pet-panel:visibility', false);
    return { ok: true };
  });
  // 桌宠右键菜单
  // 透明桌宠默认让鼠标穿透，只有指针停在可见元素上时才接管点击
  ipcMain.handle('pet:setClickThrough', (e, ignore) => {
    if (petWindow && !petWindow.isDestroyed()) {
      petWindow.setIgnoreMouseEvents(!!ignore, { forward: true });
    }
    return { ok: true };
  });
  ipcMain.handle('pet:contextMenu', () => {
    const menu = Menu.buildFromTemplate([
      { label: '打开工作台', click: () => showMainWindow() },
      { label: '新建待办', click: () => sendToMain('app:new-task') },
      { type: 'separator' },
      { label: '今日视图', click: () => sendToMain('app:switch-view', 'today') },
      { label: '清单', click: () => sendToMain('app:switch-view', 'list') },
      { type: 'separator' },
      { label: '退出', click: () => { isQuitting = true; app.quit(); } }
    ]);
    menu.popup({ window: petWindow });
    return { ok: true };
  });
  // 桌宠显示/隐藏
  ipcMain.handle('pet:setVisible', (e, visible) => {
    if (petWindow) {
      if (visible) petWindow.show();
      else {
        petWindow.hide();
        hidePetPanel();
      }
    }
    return { ok: true };
  });
  // 窗口控制
  ipcMain.handle('window:minimize', () => mainWindow && mainWindow.minimize());
  ipcMain.handle('window:hide', () => mainWindow && mainWindow.hide());
  ipcMain.handle('window:quit', () => { isQuitting = true; app.quit(); });
  ipcMain.handle('window:toggleMaximize', () => {
    if (!mainWindow) return { ok: false };
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
    return { ok: true, maximized: mainWindow.isMaximized() };
  });
}

/* ---------- 应用生命周期 ---------- */
app.whenReady().then(() => {
  app.setAppUserModelId('com.workhelper.desktop');
  store.init();
  registerIpc();
  createMainWindow();
  createPetWindow();
  createPetPanelWindow();
  createTray();
  registerShortcuts();
  applyAutoStart();
  startReminderEngine();
  scheduleAutoUpdateCheck();
  // MCP 默认关闭，只有用户显式开启过才监听本机回环端口。
  if (store.getSettings().mcpEnabled) {
    syncMcpService(true).catch((error) => console.error('[mcp] 启动失败:', error && error.message));
  }
  screen.on('display-removed', ensurePetVisible);
  screen.on('display-metrics-changed', ensurePetVisible);

  // 每日备份
  if (store.getSettings().autoBackup) {
    setInterval(() => {
      const h = new Date().getHours();
      if (h === 22) store.backup();
    }, 3600000);
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
      createPetWindow();
      createPetPanelWindow();
    } else {
      showMainWindow();
    }
  });
});

app.on('before-quit', () => {
  isQuitting = true;
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  if (reminderTimer) clearInterval(reminderTimer);
  // stop() 会先同步删除端点文件，进程立即退出也不会让代理连到失效端口。
  mcpBridge.stop();
});

app.on('window-all-closed', () => {
  // 常驻应用：不因窗口关闭而退出
});
