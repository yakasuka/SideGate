const { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const net = require('net');
const { execFileSync } = require('child_process');

const APP_NAME = '旁路开关 SideGate';

const IE_PATH = 'Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const BACKUP_PATH = 'Software\\OpenWrtProxySwitchBackup';
const RUN_PATH = 'Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const RUN_NAME = 'OpenWrtProxyTray';
const LOGOFF_PARENT = 'Software\\Policies\\Microsoft\\Windows\\System\\Scripts\\Logoff\\0';
const LOGOFF_KEY = LOGOFF_PARENT + '\\0';

const LOCAL_PROXY_PORT = 7894;
const LOCAL_PROXY = `127.0.0.1:${LOCAL_PROXY_PORT}`;

const CONFIG_DIR = path.join(
  process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
  'OpenWrtProxyTray'
);
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const ICON_DARK = path.join(__dirname, 'icon-black.ico');
const ICON_LIGHT = path.join(__dirname, 'icon-white.ico');
const TRAY_DARK = path.join(__dirname, 'tray-light.ico');
const TRAY_LIGHT = path.join(__dirname, 'tray-dark.ico');

let tray = null;
let trayMenu = null;
let mainWindow = null;
let quitting = false;
const servers = [];

// ---------------------------------------------------------------------------
// PowerShell helpers —— 所有注册表读写合并为一次进程调用，避免数十次进程启动
// ---------------------------------------------------------------------------

function ps(script) {
  return execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { encoding: 'utf8', windowsHide: true, timeout: 15000 }
  );
}

function esc(value) {
  return String(value).replace(/'/g, "''");
}

// 多个 PS 语句拼成一个脚本，一次执行
const PS_PRELUDE = `
$ErrorActionPreference='SilentlyContinue'
function OpRW($p){ [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($p,$true) }
function OpRO($p){ [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($p,$false) }
function MkKey($p){ [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($p,$true) }
function GetV($k,$n){ if($k){$k.GetValue($n,$null)}else{$null} }
function SetV($k,$n,$v,$kind){ if($k){ if($null -eq $v){$k.DeleteValue($n,$false)}else{$k.SetValue($n,$v,$kind)} } }
function DelV($k,$n){ if($k){$k.DeleteValue($n,$false)} }
`;

function psBool(v) { return v ? '$true' : '$false'; }

// 一次性完成：备份 -> 连接/断开 -> 自启动 -> 关机钩子 -> 输出状态
function bulkApply(cfg, connect, applyHooks) {
  const boot = `"${process.execPath}" --boot`;
  const off = `"${process.execPath}" --off`;
  const fields = "@('ProxyEnable','ProxyServer','ProxyOverride','AutoConfigURL'," +
    "'AutoConfigFlags','AutoDetect','ProxyUser','ProxyPass')";
  const script = PS_PRELUDE + `
$iePath='${esc(IE_PATH)}'; $bkPath='${esc(BACKUP_PATH)}'; $runPath='${esc(RUN_PATH)}'
$logParent='${esc(LOGOFF_PARENT)}'; $logKey='${esc(LOGOFF_KEY)}'
$local='${esc(LOCAL_PROXY)}'; $runName='${esc(RUN_NAME)}'
$bootCmd='${esc(boot)}'; $offCmd='${esc(off)}'
$fields=${fields}
$connect=${psBool(connect)}; $applyHooks=${psBool(applyHooks)}

$ie=OpRW $iePath
$bk=MkKey $bkPath

# --- 首次备份（保留用户原有代理设置） ---
if([string](GetV $bk 'done') -ne '1'){
  $snap=@{}
  foreach($n in $fields){
    $v=GetV $ie $n
    if($null -eq $v){ $snap[$n]=@{ null=$true } }
    else {
      $kind=[string]$ie.GetValueKind($n)
      if($v -is [byte[]]){ $snap[$n]=@{ kind='Binary'; value=($v -join ',') } }
      else { $snap[$n]=@{ kind=$kind; value=[string]$v } }
    }
  }
  $bk.SetValue('snapshot',($snap|ConvertTo-Json -Compress -Depth 6),'String')
  $bk.SetValue('done',1,'DWord')
}

if($connect){
  SetV $ie 'AutoDetect' 0 ([Microsoft.Win32.RegistryValueKind]::DWord)
  SetV $ie 'ProxyServer' $local ([Microsoft.Win32.RegistryValueKind]::String)
  SetV $ie 'ProxyEnable' 1 ([Microsoft.Win32.RegistryValueKind]::DWord)
  DelV $ie 'AutoConfigURL'
} else {
  # --- 恢复原设置（兼容旧版数组格式备份） ---
  $raw=GetV $bk 'snapshot'
  if($raw){
    try{
      $snap=$raw|ConvertFrom-Json
      $legacy=$false
      foreach($p in $snap.PSObject.Properties){
        $n=$p.Name; $item=$p.Value
        if($null -eq $item){ DelV $ie $n; continue }
        if($item -is [array]){
          $legacy=$true
          $t=[string]$item[0]; $val=$item[1]
        } elseif($item.null){ DelV $ie $n; continue }
        else {
          # 新版备份用 kind，旧版用 type —— 两种都要认
          $t=[string]$item.kind
          if([string]::IsNullOrEmpty($t)){ $t=[string]$item.type }
          $val=$item.value
        }
        if($null -eq $val){ DelV $ie $n; continue }
        if($t -eq 'DWord' -or $t -eq 'int'){
          SetV $ie $n ([int]$val) ([Microsoft.Win32.RegistryValueKind]::DWord)
        } elseif($t -eq 'Binary' -or $t -eq 'binary'){
          $bytes=@([string]$val -split ',' | ForEach-Object{[byte]$_})
          SetV $ie $n ([byte[]]$bytes) ([Microsoft.Win32.RegistryValueKind]::Binary)
        } else {
          SetV $ie $n ([string]$val) ([Microsoft.Win32.RegistryValueKind]::String)
        }
      }
      if($legacy){ DelV $bk 'done' }
    }catch{}
  } else {
    SetV $ie 'ProxyEnable' 0 ([Microsoft.Win32.RegistryValueKind]::DWord)
    DelV $ie 'AutoConfigURL'; DelV $ie 'ProxyUser'; DelV $ie 'ProxyPass'
  }
}

if($applyHooks){
  $run=OpRW $runPath
  if(${psBool(!!cfg.autostart)}){ $run.SetValue($runName,$bootCmd,'String') } else { $run.DeleteValue($runName,$false) }
  foreach($old in @('OpenWrtProxyGui','OpenWrtProxyRelay','OpenWrtProxySwitch')){ $run.DeleteValue($old,$false) }
  if(${psBool(!!cfg.logoffOff)}){
    $lk=MkKey $logKey
    $lk.SetValue('Script',$offCmd,'String')
    $lk.SetValue('Parameters','','String')
    $lk.SetValue('ExecTime',[byte[]](0..15),'Binary')
  } else {
    if(Test-Path "HKCU:\\$logParent"){ Remove-Item -Path "HKCU:\\$logParent" -Recurse -Force }
  }
}

$en=GetV $ie 'ProxyEnable'; $sv=GetV $ie 'ProxyServer'
$run2=OpRO $runPath
$lk2=OpRO $logKey
@{ connected=(([int]$en -eq 1) -and ([string]$sv -eq $local));
   autostart=($null -ne (GetV $run2 $runName));
   logoffOff=($null -ne (GetV $lk2 'Script')) } | ConvertTo-Json -Compress
`;
  try {
    return JSON.parse(ps(script).trim());
  } catch (e) {
    return null;
  }
}

// 一次性读取当前状态
function bulkRead() {
  const script = PS_PRELUDE + `
$ie=OpRO '${esc(IE_PATH)}'; $run=OpRO '${esc(RUN_PATH)}'; $lk=OpRO '${esc(LOGOFF_KEY)}'
$en=GetV $ie 'ProxyEnable'; $sv=GetV $ie 'ProxyServer'
@{ connected=(([int]$en -eq 1) -and ([string]$sv -eq '${esc(LOCAL_PROXY)}'));
   autostart=($null -ne (GetV $run '${esc(RUN_NAME)}'));
   logoffOff=($null -ne (GetV $lk 'Script')) } | ConvertTo-Json -Compress
`;
  try {
    return JSON.parse(ps(script).trim());
  } catch (e) {
    return { connected: false, autostart: false, logoffOff: false };
  }
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function defaultConfig() {
  return {
    connected: false,
    proxy: '',
    user: '',
    password: '',
    autostart: false,
    logoffOff: false,
    theme: 'light',
  };
}

// 代理地址统一规范为 主机:端口，非法输入不落盘
function normalizeProxy(value) {
  const m = /^([^:\s]+):(\d{1,5})$/.exec(String(value || '').trim());
  if (!m) return null;
  const port = Number(m[2]);
  if (port < 1 || port > 65535) return null;
  return `${m[1]}:${port}`;
}

function parseProxy(value) {
  const normalized = normalizeProxy(value);
  if (!normalized) return null;
  const [host, port] = normalized.split(':');
  return { host, port: Number(port) };
}

function iconForTheme(theme) { return theme === 'dark' ? ICON_LIGHT : ICON_DARK; }
function trayIconForTheme(theme) { return theme === 'dark' ? TRAY_LIGHT : TRAY_DARK; }

function applyTheme(theme) {
  if (tray && !tray.isDestroyed()) tray.setImage(nativeImage.createFromPath(trayIconForTheme(theme)));
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setIcon(iconForTheme(theme));
}

// 主题切换是纯本地操作：不碰注册表、不探测网络、不重建整份托盘菜单
function setTheme(theme) {
  if (theme !== 'dark' && theme !== 'light') return;
  const cfg = loadConfig();
  cfg.theme = theme;
  saveConfig(cfg);
  // 图标/菜单同步属于锦上添花，任何异常都不能让主进程崩掉或影响换肤
  try { applyTheme(theme); } catch (e) { /* ignore */ }
  try {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('theme-changed', theme);
  } catch (e) { /* ignore */ }
}

function loadConfig() {
  const cfg = defaultConfig();
  try { Object.assign(cfg, JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))); } catch (e) { /* defaults */ }
  return cfg;
}

function saveConfig(cfg) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
}

// ---------------------------------------------------------------------------
// Local authenticated relay
// ---------------------------------------------------------------------------

function startRelay() {
  if (servers.length) return;
  const proxyServer = net.createServer((socket) => {
    let upstream = null;
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      if (!upstream) {
        buffer = Buffer.concat([buffer, chunk]);
        const sep = buffer.indexOf('\r\n\r\n');
        if (sep < 0) return;
        const cfg = loadConfig();
        const head = buffer.slice(0, sep).toString('latin1');
        const lines = head.split('\r\n');
        const requestLine = lines[0];
        const isConnect = requestLine.toUpperCase().startsWith('CONNECT ');
        let headers = lines.slice(1).filter(
          (line) => line && !/^(proxy-authorization|proxy-connection):/i.test(line)
        );
        if (!isConnect) {
          headers = headers.filter((line) => !/^connection:/i.test(line));
          headers.push('Connection: close');
        }
        // 只有配置了账号或密码才注入认证头，适配无需认证的本地/局域网代理
        const needAuth = !!(cfg.user || cfg.password);
        const authHeader = needAuth
          ? `Proxy-Authorization: Basic ${Buffer.from(`${cfg.user || ''}:${cfg.password || ''}`, 'utf8').toString('base64')}`
          : null;
        const newHead = [requestLine, ...(authHeader ? [authHeader] : []), ...headers].join('\r\n') + '\r\n\r\n';
        const parsed = parseProxy(cfg.proxy);
        if (!parsed) { socket.destroy(); return; }
        upstream = net.connect(parsed.port, parsed.host, () => {
          upstream.write(Buffer.from(newHead, 'latin1'));
          const rest = buffer.slice(sep + 4);
          if (rest.length) upstream.write(rest);
          buffer = Buffer.alloc(0);
        });
        upstream.on('data', (data) => socket.write(data));
        upstream.on('end', () => socket.end());
        upstream.on('error', () => socket.destroy());
        socket.on('error', () => upstream && upstream.destroy());
      } else {
        upstream.write(chunk);
      }
    });
    socket.on('error', () => {});
  });
  proxyServer.listen(LOCAL_PROXY_PORT, '127.0.0.1');
  servers.push(proxyServer);
}

function relayRunning() {
  return new Promise((resolve) => {
    const socket = net.connect(LOCAL_PROXY_PORT, '127.0.0.1');
    socket.setTimeout(400);
    socket.on('connect', () => { socket.destroy(); resolve(true); });
    socket.on('error', () => resolve(false));
    socket.on('timeout', () => { socket.destroy(); resolve(false); });
  });
}

function routerReachable(cfg) {
  return new Promise((resolve) => {
    const parsed = parseProxy(cfg.proxy);
    if (!parsed) { resolve(false); return; }
    const socket = net.connect(parsed.port, parsed.host);
    socket.setTimeout(1200);
    socket.on('connect', () => { socket.destroy(); resolve(true); });
    socket.on('error', () => resolve(false));
    socket.on('timeout', () => { socket.destroy(); resolve(false); });
  });
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

function setProxyFast(on, cfg, applyHooks) {
  if (on) startRelay();
  return bulkApply(cfg, on, applyHooks);
}

function applyConnection(on) {
  const cfg = loadConfig();
  cfg.connected = on;
  saveConfig(cfg);
  const reg = setProxyFast(on, cfg, false) || {};
  updateTrayMenu({ ...reg, connected: on });
  notifyState();
}

// 两项网络探测并行；reg 可由调用方直接传入，避免重复启动 PowerShell
async function buildState(cfg, reg) {
  const r = reg || {};
  const [relay, router] = await Promise.all([relayRunning(), routerReachable(cfg)]);
  return {
    connected: !!r.connected,
    config: cfg,
    autostart: !!r.autostart,
    logoffOff: !!r.logoffOff,
    relayRunning: relay,
    routerReachable: router,
  };
}

function getState() {
  return buildState(loadConfig(), bulkRead());
}

function notifyState() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    getState().then((state) => mainWindow.webContents.send('state-changed', state));
  }
}

// ---------------------------------------------------------------------------
// Tray and window
// ---------------------------------------------------------------------------

function showWindow() {
  if (!mainWindow) createWindow();
  mainWindow.show();
  mainWindow.focus();
}

function createWindow() {
  if (mainWindow) return;
  mainWindow = new BrowserWindow({
    width: 360,
    height: 300,
    resizable: false,
    frame: false,
    transparent: true,
    icon: iconForTheme(loadConfig().theme),
    title: APP_NAME,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.loadFile(path.join(__dirname, 'index.html'));
  mainWindow.on('close', (event) => {
    if (!quitting) { event.preventDefault(); mainWindow.hide(); }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}

function updateTrayMenu(state) {
  if (!tray) return;
  const reg = state || bulkRead() || {};
  const connected = !!reg.connected;
  // 原生托盘菜单无法自定义外观，保持最少项目：去掉禁用标题、勾选框和多余分隔线
  const template = [
    { label: '打开主界面', click: showWindow },
    { type: 'separator' },
    { label: connected ? '断开代理' : '连接代理', click: () => applyConnection(!connected) },
    { type: 'separator' },
    {
      label: '切换主题',
      click: () => setTheme(loadConfig().theme === 'dark' ? 'light' : 'dark'),
    },
    {
      label: '退出',
      click: () => { quitting = true; setProxyFast(false, loadConfig(), false); app.quit(); },
    },
  ];
  trayMenu = Menu.buildFromTemplate(template);
  tray.setContextMenu(trayMenu);
}

function buildTray() {
  tray = new Tray(trayIconForTheme(loadConfig().theme));
  tray.setToolTip(APP_NAME);
  tray.on('click', showWindow);
  updateTrayMenu();
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

ipcMain.on('window-minimize', () => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.minimize();
});
ipcMain.on('window-close', () => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
});
ipcMain.on('window-resize', (event, width, height) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setContentSize(Math.round(width), Math.round(height));
  }
});

// 单向通知：渲染进程先立即换肤，主进程只更新托盘图标与菜单文字
ipcMain.on('set-theme', (_, theme) => setTheme(theme));

ipcMain.handle('get-state', () => getState());

ipcMain.handle('apply-settings', (event, input) => {
  const cfg = loadConfig();
  if (input.proxy !== undefined) {
    const proxy = normalizeProxy(input.proxy);
    if (!proxy) throw new Error('代理地址格式不正确，应为 主机:端口');
    cfg.proxy = proxy;
  }
  if (input.user !== undefined) cfg.user = String(input.user).trim();
  if (input.password !== undefined) cfg.password = String(input.password);
  if (input.autostart !== undefined) cfg.autostart = !!input.autostart;
  if (input.logoffOff !== undefined) cfg.logoffOff = !!input.logoffOff;
  if (input.theme === 'dark' || input.theme === 'light') cfg.theme = input.theme;
  const target = input.connected !== undefined ? !!input.connected : cfg.connected;
  cfg.connected = target;

  saveConfig(cfg);
  startRelay();
  const reg = bulkApply(cfg, target, true) || {};
  const state = { ...reg, connected: target };
  applyTheme(cfg.theme);
  updateTrayMenu(state);
  return buildState(cfg, state);
});

ipcMain.handle('test-connection', () => routerReachable(loadConfig()));

ipcMain.handle('uninstall', () => {
  const cfg = loadConfig();
  cfg.autostart = false; cfg.logoffOff = false; cfg.connected = false;
  const reg = setProxyFast(false, cfg, true) || {};
  try { fs.unlinkSync(CONFIG_FILE); } catch (e) { /* ignore */ }
  const state = { ...reg, connected: false };
  updateTrayMenu(state);
  return buildState(cfg, state);
});

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------

const args = process.argv.slice(1);
const isOffFlag = args.includes('--off');
const isBootFlag = args.includes('--boot');

if (isOffFlag) {
  setProxyFast(false, loadConfig(), false);
  app.quit();
} else {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
  } else {
    app.on('second-instance', showWindow);
    app.whenReady().then(async () => {
      Menu.setApplicationMenu(null);
      startRelay();
      const cfg = loadConfig();
      if (isBootFlag) {
        setProxyFast(cfg.connected && (await routerReachable(cfg)), cfg, false);
      } else {
        setProxyFast(cfg.connected, cfg, false);
      }
      buildTray();
      if (!isBootFlag) createWindow();
      applyTheme(loadConfig().theme);
    });
    app.on('before-quit', () => { quitting = true; });
  }
}
