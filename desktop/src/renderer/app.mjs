/*
 * Agent Quota Relay — renderer.
 * Native ESM, no framework, no build step. Only talks to window.bridge.
 * All server-provided text is written with textContent / createElement.
 */

const REFRESH_MS = 15_000;
const BACKOFF_MS = [2_000, 4_000, 8_000, 30_000];
const MAX_RUNS = 3;
const DEMO = new URLSearchParams(location.search).has('demo');

const STATUS_TEXT = {
  succeeded: '已完成', failed: '失败', starting: '启动中', running: '运行中',
  interrupted: '已中断', queued: '待运行', cancelled: '已取消',
  ok: '成功', unknown: '未知', exhausted: '已耗尽',
};
const ERROR_TEXT = {
  auth: '登录', env: '运行环境', quota: '额度', timeout: '超时', verify: '验收',
  task: '执行失败', policy: '权限限制', transient: '临时故障', input: '输入', busy: '正忙',
  permission_denied: '权限拒绝', cancelled: '已停止', stop_unconfirmed: '停止未确认', workspace_recovery: '工作区待检查',
};
const PHASE_TEXT = { preflight: '准备', execution: '执行', verification: '验收', evidence: '保存现场' };
const AGENT_ACTIVITY = { reading: '读取资料', editing: '修改文件', checking: '运行指定检查', command: '执行命令', replying: '生成回复' };
const MODE_LABEL = { write: '写', read: '只读' };

/* ---------------------------------------------------------------- DOM refs */

const $ = (id) => document.getElementById(id);
const bootEl = $('boot');
const bootTitle = $('boot-title');
const bootDetail = $('boot-detail');
const contentEl = $('content');
const footEl = $('foot');
const offlineEl = $('offline');
const offlineText = $('offline-text');
const hostBtn = $('host');
const hostLabel = $('host-label');
const hostMenu = $('host-menu');
const segmented = $('segmented');
const tabs = [...segmented.querySelectorAll('button[role="tab"]')];
const panelWrite = $('panel-write');
const panelRead = $('panel-read');
const writeList = $('write-list');
const readList = $('read-list');
const writeSummary = $('write-summary');
const readSummary = $('read-summary');
const probeBtn = $('probe');
const probeAllBtn = $('probe-all');
const probeDialog = $('probe-dialog');
const probeSub = $('probe-sub');
const probeBody = $('probe-body');
const probeClose = $('probe-close');
const refreshBtn = $('refresh');
const consoleBtn = $('console');
const runsList = $('runs-list');
const runsSummary = $('runs-summary');
const rewardsLabel = $('rewards-label');
const rewardsPips = $('rewards-pips');
const rewardsOpen = $('rewards-open');
const toastEl = $('toast');
const dialog = $('run-dialog');
const dialogSub = $('run-dialog-sub');
const dialogBody = $('run-dialog-body');
const dialogClose = $('run-dialog-close');

const confirmDialog = $('confirm-dialog');
const confirmText = $('confirm-text');
const confirmOk = $('confirm-ok');
const confirmCancel = $('confirm-cancel');

function confirmAction(message, okLabel = '继续') {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      confirmDialog.close();
      resolve(value);
    };
    confirmText.textContent = message;
    confirmOk.textContent = okLabel;
    confirmOk.onclick = () => finish(true);
    confirmCancel.onclick = () => finish(false);
    confirmDialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      finish(false);
    }, { once: true });
    confirmDialog.showModal();
  });
}

/* ------------------------------------------------------------------ state */

const state = {
  hosts: [],
  host: null,
  dashboard: null,
  mode: 'write',
  timer: null,
  inFlight: false,
  pending: false,
  fails: 0,
  conn: 'ok',
  probeBusy: false,
  rewardBusy: false,
  toastTimer: null,
};

/* ---------------------------------------------------------------- helpers */

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function errText(kind) {
  return (kind && ERROR_TEXT[kind]) || '未知原因';
}

function adapterById(id) {
  return (state.dashboard?.adapters || []).find((item) => item.id === id) || null;
}

function adapterLabel(id) {
  if (!id) return '—';
  return adapterById(id)?.label || id;
}

function routing(mode) {
  const list = state.dashboard?.settings?.routing?.[mode];
  return Array.isArray(list) ? list : [];
}

function modelsFor(id) {
  const entry = state.dashboard?.settings?.models?.[id];
  return entry && typeof entry === 'object' ? entry : {};
}

function baseSubtitle(id, mode) {
  const list = modelsFor(id)[mode];
  const model = Array.isArray(list) && typeof list[0] === 'string' && list[0] ? list[0] : '默认模型';
  return `${MODE_LABEL[mode]} · ${model}`;
}

function hhmm(value) {
  const t = Date.parse(value);
  if (!Number.isFinite(t)) return '—';
  return new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(t));
}

function relTime(value) {
  const t = Date.parse(value);
  if (!Number.isFinite(t)) return '—';
  const diff = Date.now() - t;
  if (diff < 60_000) return '刚刚';
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} 天前`;
  return new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' }).format(new Date(t));
}

function showToast(text) {
  toastEl.textContent = text;
  toastEl.classList.add('show');
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2_600);
}

/* --------------------------------------------------------------- bridge */

function createDemoBridge() {
  const now = Date.now();
  const iso = (offsetMs) => new Date(now + offsetMs).toISOString();
  const hosts = [
    { id: 'codex', label: 'Codex', host: 'codex · 本机' },
    { id: 'claude', label: 'Claude Code', host: 'claude · 本机' },
    { id: 'opencode', label: 'OpenCode', host: 'opencode · 本机' },
  ];
  const cooldown = { kind: 'quota', until: iso(32 * 60_000) };
  const adapters = [
    { id: 'codebuddy', label: 'CodeBuddy CLI', installed: true, disabled: false, auth: 'ok', ready: true, cooldown: null, lastError: null },
    { id: 'qoder', label: 'Qoder CN CLI', installed: true, disabled: false, auth: 'ok', ready: true, cooldown: null, lastError: null },
    { id: 'trae', label: 'TRAE CLI', installed: true, disabled: false, auth: 'ok', ready: false, cooldown, lastError: null },
    { id: 'copilot', label: 'GitHub Copilot CLI', installed: true, disabled: false, auth: 'missing', ready: false, cooldown: null, lastError: null },
    { id: 'opencode', label: 'OpenCode', installed: true, disabled: false, auth: 'ok', ready: true, cooldown: null, lastError: null },
    { id: 'gemini', label: 'Gemini CLI', installed: false, disabled: false, auth: 'unknown', ready: false, cooldown: null, lastError: null },
  ];
  const models = {
    codebuddy: { write: ['gpt-5.1-codex'], read: ['gpt-5.1'] },
    qoder: { write: ['qwen3-coder'], read: ['qwen3-coder'] },
    trae: { write: ['seed-1.6'], read: [] },
    copilot: { write: [], read: [] },
    opencode: { write: ['claude-sonnet-4.5'], read: ['claude-sonnet-4.5'] },
    gemini: { write: [], read: [] },
  };
  const runs = [
    { id: 'run_20261130_a1', mode: 'write', status: 'succeeded', adapter: 'codebuddy', model: 'gpt-5.1-codex', durationMs: 820, updatedAt: iso(-2 * 60_000), verification: { passed: 3, total: 3 }, errorKind: null, stageId: 'apply' },
    { id: 'run_20261130_b2', mode: 'write', status: 'failed', adapter: 'qoder', model: 'qwen3-coder', durationMs: null, updatedAt: iso(-15 * 60_000), verification: { passed: 1, total: 2 }, errorKind: 'verify', stageId: 'apply' },
    { id: 'run_20261130_c3', mode: 'read', status: 'succeeded', adapter: 'opencode', model: 'claude-sonnet-4.5', durationMs: 1_240, updatedAt: iso(-63 * 60_000), verification: { passed: 2, total: 2 }, errorKind: null, stageId: null },
  ];
  const rewardItems = [
    { id: 'workbuddy', label: 'WorkBuddy / CodeBuddy CN', appName: 'WorkBuddy', confirmed: true },
    { id: 'trae', label: 'TRAE CN', appName: 'TRAE CN', confirmed: false },
    { id: 'qoder', label: 'Qoder CN', appName: 'Qoder CN', confirmed: false },
  ];
  const dashboard = {
    revision: 'demo-rev-1',
    settings: {
      routing: { write: ['codebuddy', 'qoder', 'trae', 'copilot'], read: ['opencode', 'qoder', 'codebuddy'] },
      models,
      lowQuotaStages: false,
    },
    adapters,
    runs,
    recommendations: { read: null, write: null },
    rewards: { day: iso(0).slice(0, 10), items: rewardItems, reminder: { enabled: false, time: '10:05', platforms: ['workbuddy', 'trae', 'qoder'] } },
    reminder: { supported: true, registered: false },
  };
  const detail = {
    ...runs[1],
    attempts: [
      { adapter: 'codebuddy', model: 'gpt-5.1-codex', status: 'ok', durationMs: 820, verification: { passed: 3, total: 3 }, errorKind: null },
      { adapter: 'qoder', model: 'qwen3-coder', status: 'failed', durationMs: 1_010, verification: { passed: 1, total: 2 }, errorKind: 'verify' },
    ],
  };
  return {
    invoke(channel) {
      if (channel === 'hosts') return Promise.resolve({ ok: true, data: { hosts } });
      if (channel === 'dashboard') return Promise.resolve({ ok: true, data: dashboard });
      if (channel === 'run') return Promise.resolve({ ok: true, data: detail });
      if (channel === 'probe') return Promise.resolve({ ok: true, data: { ok: true, latencyMs: 820, errorKind: null } });
      if (channel === 'reward') return Promise.resolve({ ok: true, data: dashboard.rewards });
      return Promise.resolve({ ok: true, data: null });
    },
    onConnection() { return () => {}; },
  };
}

const bridge = DEMO
  ? createDemoBridge()
  : (window.bridge && typeof window.bridge.invoke === 'function' ? window.bridge : null);

async function invoke(channel, payload) {
  if (!bridge) {
    return { ok: false, error: { code: 'OFFLINE', message: '桌面客户端接口不可用。', retryable: false } };
  }
  try {
    const result = await bridge.invoke(channel, payload);
    if (result && typeof result === 'object') return result;
    return { ok: false, error: { code: 'OPERATION_FAILED', message: '桌面客户端返回了无效响应。', retryable: false } };
  } catch (error) {
    return { ok: false, error: { code: 'OPERATION_FAILED', message: error?.message || '与桌面客户端通信失败。', retryable: false } };
  }
}

/* ----------------------------------------------------------- boot states */

function showBoot(title, detail) {
  bootTitle.textContent = title;
  bootDetail.textContent = detail || '';
  bootEl.hidden = false;
  contentEl.hidden = true;
  footEl.hidden = true;
}

function showContent() {
  bootEl.hidden = true;
  contentEl.hidden = false;
  footEl.hidden = false;
}

/* ---------------------------------------------------------------- render */

function statusOf(adapter, mode) {
  if (adapter.currentHost) {
    return { key: 'off', text: '当前主控', dot: 'off', sub: '当前主控' };
  }
  if (adapter.disabled) {
    return { key: 'off', text: '不可用', dot: 'off', sub: '已停用' };
  }
  if (adapter.quotaStatus === 'exhausted') {
    return { key: 'cool', text: '额度耗尽', dot: 'cool', sub: adapter.cooldown?.until ? `冷却至 ${hhmm(adapter.cooldown.until)}` : '额度耗尽' };
  }
  if (adapter.cooldown) {
    return {
      key: 'cool',
      text: '冷却',
      dot: 'cool',
      sub: adapter.cooldown.until ? `冷却至 ${hhmm(adapter.cooldown.until)}` : '冷却中',
    };
  }
  if (adapter.installed === false) {
    return { key: 'missing', text: '未安装', dot: 'off', sub: '未安装' };
  }
  if (adapter.auth === 'missing') {
    return { key: 'off', text: '不可用', dot: 'off', sub: '未登录' };
  }
  if (adapter.ready === true) {
    const notes = [adapter.auth === 'ok' ? baseSubtitle(adapter.id, mode) : '登录待首次调用确认'];
    if (adapter.quotaStatus === 'unknown') notes.push('额度未知');
    const sub = notes.filter(Boolean).join(' · ');
    return { key: 'ok', text: '就绪', dot: 'ok', sub };
  }
  if (adapter.lastError) {
    return { key: 'error', text: '最近失败', dot: 'err', sub: errText(adapter.lastError.kind) };
  }
  return { key: 'off', text: '不可用', dot: 'off', sub: baseSubtitle(adapter.id, mode) };
}

function agentRow(rank, adapter, status) {
  const row = el('div', 'row');
  row.tabIndex = 0;
  row.setAttribute('role', 'listitem');
  row.setAttribute('aria-label', `${adapter.label || adapter.id}，${status.text}`);

  row.append(el('span', 'rank', String(rank)));

  const name = el('span', 'name');
  name.append(el('b', '', adapter.label || adapter.id));
  name.append(el('small', '', status.sub));

  const stateEl = el('span', 'state');
  stateEl.append(el('i', `dot ${status.dot}`));
  stateEl.append(document.createTextNode(status.text));

  row.append(name, stateEl);
  return row;
}

function renderAgents(mode) {
  const list = routing(mode);
  const card = mode === 'write' ? writeList : readList;
  const summaryEl = mode === 'write' ? writeSummary : readSummary;

  if (!list.length) {
    card.replaceChildren(el('div', 'empty', '这个列表还没有配置。'));
    summaryEl.replaceChildren();
    return;
  }

  let ready = 0;
  let cool = 0;
  const rows = list.map((id, index) => {
    const adapter = adapterById(id) || { id, label: id };
    const status = statusOf(adapter, mode);
    if (status.key === 'ok') ready += 1;
    if (status.key === 'cool') cool += 1;
    return agentRow(index + 1, adapter, status);
  });

  card.replaceChildren(...rows);

  const summaryDot = el('i', `dot ${ready > 0 ? 'ok' : 'off'}`);
  const summaryText = `${ready} 就绪${cool ? ` · ${cool} 冷却` : ''}`;
  summaryEl.replaceChildren(summaryDot, document.createTextNode(summaryText));
}

function runRow(run) {
  const succeeded = run.status === 'succeeded';
  const failed = run.status === 'failed';
  const glyphClass = succeeded ? 'pass' : failed ? 'fail' : 'muted';
  const glyphText = succeeded ? '✓' : failed ? '✕' : '•';

  const row = el('div', 'run');
  row.tabIndex = 0;
  row.setAttribute('role', 'listitem');
  row.setAttribute('aria-label', `查看运行记录：${STATUS_TEXT[run.status] || '未知'}`);
  row.append(el('span', `glyph ${glyphClass}`, glyphText));

  const what = el('span', 'what');
  what.append(el('b', '', STATUS_TEXT[run.status] || '未知'));
  what.append(document.createTextNode(` · ${adapterLabel(run.adapter)}`));
  if (run.errorKind) {
    what.append(el('small', '', ` · ${errText(run.errorKind)}`));
  } else if (run.verification && run.verification.total) {
    what.append(el('small', '', ` · 验收 ${run.verification.passed}/${run.verification.total}`));
  } else if (run.model) {
    what.append(el('small', '', ` · ${run.model}`));
  }
  if (run.hasCandidateReport) what.append(el('small', '', ' · 有报告'));

  row.append(what, el('span', 'when', relTime(run.updatedAt)));
  row.addEventListener('click', () => openRun(run.id));
  row.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openRun(run.id);
    }
  });
  return row;
}

function renderRuns() {
  const all = Array.isArray(state.dashboard?.runs) ? state.dashboard.runs : [];
  const shown = all.slice(0, MAX_RUNS);

  if (!shown.length) {
    runsList.replaceChildren(el('div', 'empty', '还没有运行记录。'));
    runsSummary.textContent = '—';
    return;
  }

  const today = new Date().toDateString();
  const todayCount = all.filter((run) => {
    const t = Date.parse(run.updatedAt);
    return Number.isFinite(t) && new Date(t).toDateString() === today;
  }).length;
  runsSummary.textContent = `今天 ${todayCount} 次`;

  runsList.replaceChildren(...shown.map(runRow));
}

function renderRewards() {
  const items = Array.isArray(state.dashboard?.rewards?.items) ? state.dashboard.rewards.items : [];
  const total = items.length;
  const confirmed = items.filter((item) => item.confirmed).length;

  rewardsLabel.textContent = total ? `今日领取 ${confirmed}/${total}` : '今日领取';

  const pips = items.map((item, index) => {
    const done = item.confirmed === true;
    const pip = el('button', done ? 'pip done' : 'pip', done ? '✓' : String(index + 1));
    pip.type = 'button';
    pip.setAttribute('aria-label', done ? `${item.label} 已确认` : `${item.label} 未确认，按此确认`);
    if (done) {
      pip.disabled = true;
    } else {
      pip.addEventListener('click', () => confirmReward(item));
    }
    return pip;
  });
  rewardsPips.replaceChildren(...pips);

  const firstOpen = items.find((item) => !item.confirmed);
  rewardsOpen.disabled = !firstOpen || state.rewardBusy;
  rewardsOpen.textContent = firstOpen ? '去领取' : '已全部领取';
  rewardsOpen.dataset.platform = firstOpen ? firstOpen.id : '';
}

function render() {
  if (!state.dashboard) return;
  showContent();
  renderAgents('write');
  renderAgents('read');
  renderRuns();
  renderRewards();
}

/* ---------------------------------------------------------------- loads */

function scheduleNext(ms) {
  clearTimeout(state.timer);
  state.timer = null;
  if (document.visibilityState === 'hidden') return;
  state.timer = setTimeout(() => loadDashboard(), ms);
}

function updateOffline() {
  const offline = state.conn === 'offline' || state.fails >= 3;
  offlineEl.hidden = !offline;
  if (!offline) return;
  offlineText.textContent = state.conn === 'offline'
    ? '无法连接本机服务，正在重试…'
    : `连续 ${state.fails} 次刷新失败，正在重试…`;
}

async function loadDashboard() {
  if (!state.host) return;
  if (state.inFlight) {
    state.pending = true;
    return;
  }
  state.inFlight = true;
  const hostId = state.host.id;

  try {
    const result = await invoke('dashboard', { hostId });
    if (state.host?.id !== hostId) return;
    if (!result.ok) {
      throw result.error || { message: '加载失败。' };
    }
    state.dashboard = result.data || {};
    state.fails = 0;
    updateOffline();
    render();
    scheduleNext(REFRESH_MS);
  } catch (error) {
    if (state.host?.id !== hostId) return;
    state.fails += 1;
    updateOffline();
    if (!state.dashboard) {
      showBoot('无法加载本机数据', error?.message || '请稍后重试。');
    }
    const delay = BACKOFF_MS[Math.min(state.fails - 1, BACKOFF_MS.length - 1)];
    scheduleNext(delay);
  } finally {
    state.inFlight = false;
    if (state.pending) {
      state.pending = false;
      loadDashboard();
    }
  }
}

/* -------------------------------------------------------------- host menu */

function renderHost() {
  hostLabel.textContent = state.host?.label || '选择宿主';
}

function renderHostMenu() {
  const items = state.hosts.map((host) => {
    const button = el('button', 'menu-item');
    button.type = 'button';
    button.setAttribute('role', 'menuitem');
    button.setAttribute('aria-checked', String(host.id === state.host?.id));
    button.append(el('b', 'menu-label', host.label || host.id));
    button.append(el('small', 'menu-host', host.host || host.id));
    button.addEventListener('click', () => switchHost(host));
    return button;
  });
  hostMenu.replaceChildren(...items);
}

function openMenu() {
  hostMenu.hidden = false;
  hostBtn.setAttribute('aria-expanded', 'true');
  hostMenu.querySelector('.menu-item')?.focus();
}

function closeMenu() {
  hostMenu.hidden = true;
  hostBtn.setAttribute('aria-expanded', 'false');
}

function toggleMenu() {
  if (hostMenu.hidden) openMenu();
  else closeMenu();
}

function switchHost(host) {
  closeMenu();
  if (host.id === state.host?.id) return;
  state.host = host;
  state.dashboard = null;
  state.fails = 0;
  updateOffline();
  renderHost();
  renderHostMenu();
  showBoot('正在切换宿主…', host.label || host.id);
  loadDashboard();
}

/* ----------------------------------------------------------------- probe */

function firstReady(mode) {
  for (const id of routing(mode)) {
    const adapter = adapterById(id);
    if (!adapter) continue;
    if (statusOf(adapter, mode).key === 'ok') return adapter;
  }
  return null;
}

function readyList(mode) {
  const list = [];
  for (const id of routing(mode)) {
    const adapter = adapterById(id);
    if (adapter && statusOf(adapter, mode).key === 'ok') list.push(adapter);
  }
  return list;
}

async function onProbe() {
  if (state.probeBusy || !state.host) return;
  const target = firstReady(state.mode);
  if (!target) {
    showToast('当前列表没有就绪的 Agent');
    return;
  }
  if (!(await confirmAction('试跑会真实调用该 Agent，可能消耗额度。', '继续试跑'))) return;

  state.probeBusy = true;
  probeBtn.disabled = true;
  const startedAt = Date.now();
  probeBtn.textContent = '试跑中…';
  const ticker = setInterval(() => {
    probeBtn.textContent = `试跑中… ${Math.round((Date.now() - startedAt) / 1000)}s`;
  }, 1000);
  try {
    const result = await invoke('probe', { hostId: state.host.id, adapterId: target.id });
    if (!result.ok) throw result.error || { message: '试跑失败。' };
    const data = result.data || {};
    if (data.ok) {
      const latency = Number.isFinite(data.latencyMs) ? `${data.latencyMs}ms` : '—';
      showToast(`${target.label || target.id} 试跑通过 · ${latency}`);
    } else {
      showToast(`${target.label || target.id} 试跑失败 · ${errText(data.errorKind)}`);
    }
  } catch (error) {
    showToast(error?.message || '试跑失败。');
  } finally {
    clearInterval(ticker);
    state.probeBusy = false;
    probeBtn.disabled = false;
    probeBtn.textContent = '试跑一次';
    loadDashboard();
  }
}

async function onProbeAll() {
  if (state.probeBusy || !state.host) return;
  const targets = readyList(state.mode);
  if (!targets.length) {
    showToast('当前列表没有就绪的 Agent');
    return;
  }
  const minutes = Math.max(1, Math.round((targets.length * 20) / 60));
  const ok = await confirmAction(
    `会依次真实调用 ${targets.length} 个 Agent。每个大约 20 秒，总共可能要 ${minutes} 分钟甚至更久，并且会分别消耗各家额度。期间请不要关闭面板。`,
    '开始（耗时较长）',
  );
  if (!ok) return;

  state.probeBusy = true;
  probeBtn.disabled = true;
  probeAllBtn.disabled = true;
  const results = [];
  try {
    for (const [index, target] of targets.entries()) {
      const label = target.label || target.id;
      probeAllBtn.textContent = `全部试跑 ${index + 1}/${targets.length}…`;
      try {
        const result = await invoke('probe', { hostId: state.host.id, adapterId: target.id });
        if (!result.ok) throw result.error || { message: '试跑失败。' };
        const data = result.data || {};
        results.push({
          label,
          ok: data.ok === true,
          detail: data.ok
            ? (Number.isFinite(data.latencyMs) ? `${data.latencyMs}ms` : '通过')
            : errText(data.errorKind),
        });
      } catch (error) {
        results.push({ label, ok: false, detail: error?.message || '试跑失败。' });
        if (error?.code === 'PROBE_BUSY') break;
      }
    }
  } finally {
    state.probeBusy = false;
    probeBtn.disabled = false;
    probeAllBtn.disabled = false;
    probeAllBtn.textContent = '全部试跑';
  }
  showProbeResults(results);
  loadDashboard();
}

function showProbeResults(results) {
  const passed = results.filter((item) => item.ok).length;
  probeSub.textContent = `${passed}/${results.length} 通过`;
  probeBody.replaceChildren(...results.map((item) => {
    const row = el('div', 'probe-row');
    const glyph = el('span', `probe-glyph ${item.ok ? 'pass' : 'fail'}`, item.ok ? '✓' : '✕');
    glyph.setAttribute('aria-hidden', 'true');
    const name = el('span', 'probe-name', item.label);
    const detail = el('span', `probe-detail${item.ok ? '' : ' fail'}`, item.detail);
    row.append(glyph, name, detail);
    return row;
  }));
  if (!probeDialog.open) probeDialog.showModal();
}

/* ------------------------------------------------------------------ runs */

function renderRunDetail(detail, stopRun) {
  const passed = detail?.verification?.passed ?? 0;
  const total = detail?.verification?.total ?? 0;
  const summary = el('p', 'dialog-summary');
  summary.append(el('b', '', STATUS_TEXT[detail?.status] || '未知'));
  summary.append(document.createTextNode(` · 验收 ${passed}/${total}`));
  if (detail?.errorKind) summary.append(document.createTextNode(` · ${errText(detail.errorKind)}`));

  const meta = el('p', 'dialog-meta');
  const bits = [];
  if (detail?.adapter) bits.push(adapterLabel(detail.adapter));
  if (detail?.model) bits.push(detail.model);
  if (Number.isFinite(detail?.durationMs)) bits.push(`${detail.durationMs}ms`);
  if (detail?.updatedAt) bits.push(relTime(detail.updatedAt));
  if (detail?.progress) {
    const { phase, lastActivityAt, deadlineAt, agentActivity } = detail.progress;
    bits.push(PHASE_TEXT[phase]);
    if (Object.hasOwn(AGENT_ACTIVITY, agentActivity)) bits.push(`最近动作 ${AGENT_ACTIVITY[agentActivity]}`);
    if (lastActivityAt) bits.push(`最后输出 ${new Date(lastActivityAt).toLocaleTimeString('zh-CN')}`);
    if (deadlineAt) bits.push(`距时限 ${Math.max(0, Math.ceil((Date.parse(deadlineAt) - Date.now()) / 1000))} 秒`);
  }
  meta.textContent = bits.join(' · ') || '—';
  const controls = [summary, meta];
  if (detail?.stopState === 'requested') controls.push(el('p', 'dialog-hint', '正在停止 · 等待进程退出'));
  if (detail?.stopState === 'unconfirmed') controls.push(el('p', 'dialog-error', '停止未确认 · 请检查进程和工作区'));
  if (detail?.stopState === 'confirmed' && Number.isInteger(detail.changedDuringRunCount)) {
    controls.push(el('p', 'dialog-hint', `已停止 · ${detail.changedDuringRunCount} 个文件在运行期间发生变化`));
  }
  if (detail?.canCancel) {
    const stop = el('button', 'btn secondary', '停止运行');
    stop.type = 'button';
    stop.addEventListener('click', () => stopRun(stop));
    controls.push(stop);
  }

  const list = el('div', 'attempt-list');
  const attempts = Array.isArray(detail?.attempts) ? detail.attempts : [];
  if (!attempts.length) {
    list.append(el('p', 'dialog-hint', '没有执行明细。'));
  }
  for (const attempt of attempts) {
    const item = el('div', 'attempt');
    const head = el('div', 'attempt-head');
    head.append(el('b', '', `${adapterLabel(attempt.adapter)}${attempt.model ? ` · ${attempt.model}` : ''}`));
    head.append(el('span', `attempt-status ${attempt.status || 'unknown'}`, STATUS_TEXT[attempt.status] || '未知'));
    item.append(head);

    const parts = [];
    if (Number.isFinite(attempt.durationMs)) parts.push(`${attempt.durationMs}ms`);
    if (attempt.verification) parts.push(`验收 ${attempt.verification.passed}/${attempt.verification.total}`);
    if (attempt.errorKind) parts.push(errText(attempt.errorKind));
    item.append(el('div', 'attempt-meta', parts.join(' · ') || '—'));
    if (attempt.candidateReport) {
      const report = el('details', 'run-candidate');
      report.append(el('summary', '', '查看报告 · 待复核'), el('pre', 'candidate-report', attempt.candidateReport));
      item.append(report);
    }
    list.append(item);
  }

  dialogBody.replaceChildren(...controls, list);
}

async function openRun(runId) {
  if (!state.host || !runId || dialog.open) return;
  const hostId = state.host.id;
  dialogSub.textContent = runId;
  dialogBody.replaceChildren(el('p', 'dialog-hint', '正在读取运行详情…'));
  dialog.showModal();
  let timer;
  let closed = false;
  dialog.addEventListener('close', () => { closed = true; clearTimeout(timer); }, { once: true });
  const active = () => !closed && dialog.open && state.host?.id === hostId;

  async function stopRun(button) {
    clearTimeout(timer);
    button.disabled = true;
    try {
      const result = await invoke('run-cancel', { hostId, runId });
      if (!result.ok) throw result.error;
      await refresh();
    } catch (error) {
      if (active()) {
        showToast(error?.message || '无法提交停止请求。');
        timer = setTimeout(refresh, 3000);
      }
      button.disabled = false;
    }
  }
  async function refresh() {
    if (!active()) return;
    try {
      const result = await invoke('run', { hostId, runId });
      if (!result.ok) throw result.error;
      if (!active()) return;
      renderRunDetail(result.data, stopRun);
      if (['starting', 'running'].includes(result.data.status)) timer = setTimeout(refresh, 3000);
    } catch (error) {
      if (active()) dialogBody.replaceChildren(el('p', 'dialog-error', error?.message || '无法读取运行详情。'));
    }
  }
  await refresh();
}

/* --------------------------------------------------------------- rewards */

async function confirmReward(item) {
  if (state.rewardBusy || !state.host) return;
  const ok = await confirmAction(`只在官方客户端完成「${item.label}」的签到或领取后，才确认今天已完成。`, '已领取，确认');
  if (!ok) return;

  state.rewardBusy = true;
  renderRewards();
  try {
    const result = await invoke('reward', { hostId: state.host.id, platform: item.id, action: 'confirm' });
    if (!result.ok) throw result.error || { message: '确认失败。' };
    showToast(`已记录「${item.label}」今日确认`);
  } catch (error) {
    showToast(error?.message || '确认失败。');
  } finally {
    state.rewardBusy = false;
    loadDashboard();
  }
}

async function openReward() {
  const platform = rewardsOpen.dataset.platform;
  if (!platform || state.rewardBusy || !state.host) return;
  state.rewardBusy = true;
  renderRewards();
  try {
    const result = await invoke('reward', { hostId: state.host.id, platform, action: 'open' });
    if (!result.ok) throw result.error || { message: '打开失败。' };
    showToast(result.foregrounded
      ? '已打开官方客户端并置于前台，请在客户端内完成领取。'
      : '已请求打开官方客户端；如窗口未在前台，请手动切换。');
  } catch (error) {
    showToast(error?.message || '打开失败。');
  } finally {
    state.rewardBusy = false;
    loadDashboard();
  }
}

/* ---------------------------------------------------------------- events */

function setMode(mode) {
  state.mode = mode;
  segmented.dataset.mode = mode;
  for (const tab of tabs) tab.setAttribute('aria-selected', String(tab.dataset.mode === mode));
  panelWrite.hidden = mode !== 'write';
  panelRead.hidden = mode !== 'read';
}

let hostsRefreshPending = false;

async function loadHosts(announce = false) {
  const result = await invoke('hosts');
  if (!result.ok) throw result.error || { message: '无法获取宿主列表。' };
  const hosts = Array.isArray(result.data?.hosts) ? result.data.hosts : [];
  if (!hosts.length) {
    showBoot('没有可用的宿主', '请在本机控制台添加一个宿主后再打开弹窗。');
    return false;
  }
  const previousCount = state.hosts.length;
  const previousId = state.host?.id;
  state.hosts = hosts;
  state.host = hosts.find((host) => host.id === previousId) || hosts[0];
  renderHost();
  renderHostMenu();
  if (announce && previousCount && hosts.length !== previousCount) {
    showToast(`宿主列表已更新：${hosts.length} 个`);
  }
  return true;
}

async function refreshAll() {
  if (hostsRefreshPending) return;
  hostsRefreshPending = true;
  try {
    try {
      await loadHosts(true);
    } catch (error) {
      showToast(error?.message || '刷新宿主列表失败。');
    }
    await loadDashboard();
  } finally {
    hostsRefreshPending = false;
  }
}

function onConnection(event) {
  if (!event || typeof event.state !== 'string') return;
  state.conn = event.state;
  updateOffline();
  if (event.state === 'ok' && state.host) void refreshAll();
}

function bindEvents() {
  segmented.addEventListener('click', (event) => {
    const tab = event.target.closest('button[data-mode]');
    if (tab) setMode(tab.dataset.mode);
  });
  segmented.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    setMode(state.mode === 'write' ? 'read' : 'write');
    tabs.find((tab) => tab.dataset.mode === state.mode)?.focus();
  });

  hostBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    toggleMenu();
  });
  document.addEventListener('click', (event) => {
    if (hostMenu.hidden) return;
    if (hostMenu.contains(event.target) || hostBtn.contains(event.target)) return;
    closeMenu();
  });

  probeBtn.addEventListener('click', onProbe);
  probeBtn.addEventListener('click', onProbe);
  probeAllBtn.addEventListener('click', onProbeAll);
  probeClose.addEventListener('click', () => probeDialog.close());
  refreshBtn.addEventListener('click', () => void refreshAll());
  consoleBtn.addEventListener('click', () => invoke('console'));

  rewardsOpen.addEventListener('click', openReward);

  dialogClose.addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      clearTimeout(state.timer);
      state.timer = null;
      return;
    }
    if (state.host) void refreshAll();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (dialog.open || confirmDialog.open || probeDialog.open) return;
    if (!hostMenu.hidden) closeMenu();
    invoke('hide');
  });
}

/* ------------------------------------------------------------------ boot */

async function boot() {
  bindEvents();

  if (!bridge) {
    showBoot('请在桌面客户端中打开', '这个弹窗需要通过 Agent Quota Relay 桌面客户端启动。');
    return;
  }
  if (typeof bridge.onConnection === 'function') bridge.onConnection(onConnection);
  if (typeof bridge.onHostsRefresh === 'function') bridge.onHostsRefresh(() => { void refreshAll(); });

  try {
    if (!(await loadHosts())) return;
    await loadDashboard();
  } catch (error) {
    showBoot('无法连接本机服务', error?.message || '请稍后重试。');
  }
}

document.documentElement.dataset.demo = DEMO ? '1' : '';
boot();
