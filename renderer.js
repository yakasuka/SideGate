const $ = (id) => document.getElementById(id);
let connected = false;

// 窗口默认高度 / 展开设置后的高度（避免窗口内部滚动）
const COLLAPSED_H = 300;
const EXPANDED_H = 432;

function resizeWindow() {
  const open = $('settings').open;
  window.proxyApi.resize(360, open ? EXPANDED_H : COLLAPSED_H);
}

function normalizeProxy(value) {
  const m = /^([^:\s]+):(\d{1,5})$/.exec(String(value || '').trim());
  if (!m) return null;
  const port = Number(m[2]);
  if (port < 1 || port > 65535) return null;
  return `${m[1]}:${port}`;
}

function markProxyInvalid(invalid) {
  $('proxy').classList.toggle('invalid', invalid);
  $('proxy').title = invalid ? '请输入 主机:端口，例如 192.168.50.2:7893' : '';
}

function applyThemeInstant(theme) {
  const dark = theme === 'dark';
  document.body.classList.toggle('dark', dark);
  $('markIcon').src = dark ? 'icon-white.png' : 'icon-black.png';
  $('themeToggle').title = dark ? '切换到白色主题' : '切换到黑色主题';
}

function fillForm(state) {
  connected = !!state.connected;
  const cfg = state.config;

  applyThemeInstant(cfg.theme);

  $('badgeText').textContent = connected ? '已连接' : '未连接';
  $('modeBadge').classList.toggle('on', connected);
  $('toggleLabel').textContent = connected ? '断开代理' : '连接代理';
  $('toggle').classList.toggle('connected', connected);
  $('statusCard').dataset.mode = connected ? 'on' : 'off';
  if (!cfg.proxy) {
    $('statusCard').classList.add('need-setup');
    $('status').textContent = '首次使用：展开「连接设置」，填写代理地址并保存';
  } else {
    $('statusCard').classList.remove('need-setup');
    $('status').textContent =
      `中转 ${state.relayRunning ? '正常' : '未运行'} · ` +
      `旁路由 ${state.routerReachable ? '可达' : '不可达'} · ` +
      `自启 ${state.autostart ? '开' : '关'} / 关机 ${state.logoffOff ? '开' : '关'}`;
  }

  $('autostart').checked = !!state.autostart;
  $('logoffOff').checked = !!state.logoffOff;
  if (document.activeElement !== $('proxy')) $('proxy').value = cfg.proxy || '';
  if (document.activeElement !== $('user')) $('user').value = cfg.user || '';
  if (document.activeElement !== $('password')) $('password').value = cfg.password || '';
}

function readExtras() {
  const proxy = normalizeProxy($('proxy').value);
  markProxyInvalid(!proxy);
  if (!proxy) return null;
  return {
    proxy,
    user: $('user').value.trim(),
    password: $('password').value,
    autostart: $('autostart').checked,
    logoffOff: $('logoffOff').checked,
  };
}

// 除主按钮外的设置项统一走这里：非法地址直接拦下，不改任何状态
async function safeApply(patch) {
  const extras = readExtras();
  if (!extras) return false;
  try {
    fillForm(await window.proxyApi.applySettings({ ...extras, connected, ...patch }));
    return true;
  } catch (e) {
    await refresh();
    return false;
  }
}

async function refresh() {
  fillForm(await window.proxyApi.getState());
}

$('toggle').addEventListener('click', async () => {
  const extras = readExtras();
  if (!extras) return;
  const target = !connected;
  const btn = $('toggle');
  btn.disabled = true;
  $('toggleLabel').textContent = target ? '连接中…' : '断开中…';
  try {
    fillForm(await window.proxyApi.applySettings({ ...extras, connected: target }));
  } catch (e) {
    await refresh();
  } finally {
    btn.disabled = false;
  }
});

$('autostart').addEventListener('change', () => safeApply({}));
$('logoffOff').addEventListener('change', () => safeApply({}));

$('themeToggle').addEventListener('click', () => {
  const theme = document.body.classList.contains('dark') ? 'light' : 'dark';
  // 先换肤，不等注册表和网络探测；主进程只做轻量的图标/菜单同步
  applyThemeInstant(theme);
  window.proxyApi.setTheme(theme);
});

$('saveAuth').addEventListener('click', async () => {
  if (!(await safeApply({}))) return;
  const btn = $('saveAuth');
  const old = btn.textContent;
  btn.textContent = '已保存';
  setTimeout(() => { btn.textContent = old; }, 1200);
});

$('uninstall').addEventListener('click', async () => {
  if (!confirm('卸载并恢复原来的代理设置？')) return;
  await window.proxyApi.uninstall();
  await refresh();
});

$('settings').addEventListener('toggle', () => setTimeout(resizeWindow, 30));

$('winMin').addEventListener('click', () => window.proxyApi.minimize());
$('winClose').addEventListener('click', () => window.proxyApi.close());

window.proxyApi.onStateChanged((state) => fillForm(state));
window.proxyApi.onThemeChanged((theme) => applyThemeInstant(theme));
refresh();
resizeWindow();
