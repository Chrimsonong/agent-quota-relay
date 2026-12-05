const $ = (id) => document.getElementById(id);
const text = (id, value) => { $(id).textContent = value; };
const fragment = new URLSearchParams(location.hash.slice(1));
const incoming = fragment.get('token');
const storageKey = 'agent-bridge-token';
if (/^[a-f\d]{64}$/.test(incoming || '')) {
  sessionStorage.setItem(storageKey, incoming);
  history.replaceState(null, '', location.pathname + location.search);
}
const token = sessionStorage.getItem(storageKey);
const state = {
  hosts: [], host: null, view: null, draft: null, mode: 'write', registry: null,
  probes: new Map(), pending: new Set(), saving: false, loading: false, conflict: false,
};
const MODES = { write: '写任务', read: '只读任务' };
const STATUSES = {
  succeeded: '已完成', failed: '失败', starting: '启动中', running: '运行中', interrupted: '已中断',
  queued: '待运行', cancelled: '已取消', ok: '成功', unknown: '未知', exhausted: '已耗尽',
};
const ERRORS = { auth: '登录', env: '运行环境', quota: '额度', timeout: '超时', verify: '验收', task: '执行失败', policy: '权限限制', transient: '临时故障', input: '输入', busy: '正忙',
  permission_denied: '权限拒绝', cancelled: '已停止', stop_unconfirmed: '停止未确认', workspace_recovery: '工作区待检查' };
const PHASES = { preflight: '准备', execution: '执行', verification: '验收', evidence: '保存现场' };
const AGENT_ACTIVITY = { reading: '读取资料', editing: '修改文件', checking: '运行指定检查', command: '执行命令', replying: '生成回复' };
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' });
const date = (value) => value && Number.isFinite(Date.parse(value)) ? dateFormat.format(new Date(value)) : '—';
const duration = (ms) => ms == null ? '—' : `${(ms / 1000).toFixed(1)} 秒`;
const label = (id) => state.view?.adapters.find((item) => item.id === id)?.label || id || '—';
const dirty = () => Boolean(state.draft && JSON.stringify(state.draft) !== JSON.stringify(state.view.settings));

function element(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
}

function button(value, className, action) {
  const node = element('button', className, value);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}

function pill(value, tone = 'muted') {
  return element('span', `pill pill-${tone}`, value);
}

async function api(route, { method = 'GET', body } = {}) {
  const headers = { Authorization: `Bearer ${token || ''}` };
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(`/api/hosts${route}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const payload = await response.json();
  if (!response.ok) {
    throw Object.assign(new Error(payload.message || '请求失败。'), { status: response.status, code: payload.error });
  }
  return payload;
}

async function registryApi(route, { method = 'GET', body } = {}) {
  const headers = { Authorization: `Bearer ${token || ''}` };
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(`/api/registry${route}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const payload = await response.json();
  if (!response.ok) throw Object.assign(new Error(payload.message || '请求失败。'), { status: response.status, code: payload.error });
  return payload;
}

function hostRoute(host = state.host) {
  return `/${encodeURIComponent(host.id)}`;
}

function alertMessage(message, tone = 'danger') {
  $('app-alerts').replaceChildren(element('div', `ab-alert ab-alert-${tone}`, message));
}

function notify(message) {
  const node = element('div', 'ab-alert ab-alert-info', message);
  $('toast-region').append(node);
  setTimeout(() => node.remove(), 4_000);
}

function controls() {
  const hasView = !!state.view;
  const editing = dirty();
  $('host-select').disabled = state.loading || state.saving || state.hosts.length === 0;
  $('reload-button').disabled = !hasView || state.loading || state.saving;
  $('save-button').disabled = !hasView || state.loading || state.saving || !editing || state.conflict;
  $('config-dirty-pill').hidden = !editing;
  $('runs-refresh').disabled = !hasView || state.loading || state.pending.has('history');
  $('low-quota-toggle').disabled = !hasView || state.saving;
  const enabled = state.draft?.lowQuotaStages === true;
  $('low-quota-toggle').checked = enabled;
  text('low-quota-pill', enabled ? '已启用' : '已关闭');
  $('low-quota-pill').className = `pill pill-${enabled ? 'ok' : 'muted'}`;
  const [tone, message] = state.loading ? ['info', '正在加载']
    : state.saving ? ['info', '正在保存']
    : state.conflict ? ['danger', '配置已变更']
    : editing ? ['warn', '有未保存更改']
    : hasView ? ['ok', '与本机配置同步'] : ['muted', '未连接'];
  $('save-state').className = `save-state is-${tone}`;
  text('save-state-text', message);
}

function changeMode(mode, focus = false) {
  state.mode = mode;
  for (const key of Object.keys(MODES)) {
    const active = key === mode;
    const tab = $(`tab-${key}`);
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    $(`panel-${key}`).hidden = !active;
  }
  renderRecommendation();
  if (focus) $(`tab-${mode}`).focus();
}

function move(mode, index, offset) {
  const order = state.draft.routing[mode];
  const target = index + offset;
  if (target < 0 || target >= order.length) return;
  [order[index], order[target]] = [order[target], order[index]];
  renderPriority(mode);
  const row = $(`panel-${mode}`).querySelectorAll('.priority-row')[target];
  (row.querySelector(`button[data-offset="${offset}"]:not(:disabled)`) || row.querySelector('textarea')).focus();
  controls();
}

function renderPriority(mode) {
  const order = state.draft.routing[mode];
  const list = element('div', 'priority-list');
  order.forEach((id, index) => {
    const row = element('div', 'priority-row');
    const top = element('div', 'priority-head');
    const title = element('div', 'priority-title');
    title.append(element('strong', 'priority-name', label(id)));
    const adapter = state.view.adapters.find((item) => item.id === id);
    if (adapter?.disabled || adapter?.capabilities?.read === false) {
      title.append(pill(adapter?.disabled ? '已跳过' : '只读不派活'));
    }
    const actions = element('div', 'priority-actions');
    for (const [offset, name, direction] of [[-1, '↑', '上移'], [1, '↓', '下移']]) {
      const moveButton = button(name, 'btn btn-sm btn-outline-secondary reorder-button', () => move(mode, index, offset));
      moveButton.dataset.offset = String(offset);
      moveButton.setAttribute('aria-label', `${direction} ${id}`);
      moveButton.disabled = index + offset < 0 || index + offset >= order.length;
      actions.append(moveButton);
    }
    top.append(element('span', 'priority-rank', String(index + 1)), title, actions);
    const field = element('div', 'model-field');
    const textarea = element('textarea', 'form-control');
    textarea.id = `model-${mode}-${id}`;
    textarea.rows = 2;
    textarea.spellcheck = false;
    textarea.value = state.draft.models[id][mode].join('\n');
    textarea.addEventListener('input', () => {
      state.draft.models[id][mode] = textarea.value.split('\n').map((item) => item.trim()).filter(Boolean);
      controls();
    });
    const caption = element('label', 'model-label', `${MODES[mode]}模型 · ${id}`);
    caption.htmlFor = textarea.id;
    field.append(caption, textarea);
    row.append(top, field);
    list.append(row);
  });
  document.querySelector(`[data-mode-count="${mode}"]`).textContent = String(order.length);
  $(`panel-${mode}`).replaceChildren(list);
}

function renderRecommendation() {
  if (!state.view) return;
  text('reco-mode-label', `近期${MODES[state.mode]}记录`);
  const item = state.view.recommendations[state.mode];
  $('reco-sample-pill').hidden = !item;
  if (!item) {
    $('reco-body').replaceChildren(element('p', 'reco-empty', '有效样本不足。需要同一助手和模型至少 3 次同类任务记录。'));
    return;
  }
  text('reco-sample-pill', `${item.samples} 次`);
  const apply = button('应用到草稿', 'btn btn-sm btn-outline-primary', () => {
    const mode = state.mode;
    state.draft.routing[mode] = [item.adapter, ...state.draft.routing[mode].filter((id) => id !== item.adapter)];
    const existing = state.draft.models[item.adapter][mode];
    state.draft.models[item.adapter][mode] = [item.model, ...existing.filter((model) => model !== item.model)].slice(0, 20);
    renderPriority(mode);
    controls();
    notify('建议已加入草稿，保存后生效。');
  });
  $('reco-body').replaceChildren(
    element('h3', 'reco-title', label(item.adapter)),
    element('p', 'reco-adapter', item.model),
    element('p', 'reco-reason', item.reason),
    element('p', 'reco-note', `验收 ${item.passed}/${item.samples} · 成功样本耗时中位数 ${duration(item.medianMs)}`),
    apply,
  );
}

async function probe(item) {
  const key = `probe-${item.id}`;
  if (state.pending.has(key) || !window.confirm(`试跑 ${item.label} 会发送一次模型请求，可能消耗额度。继续吗？`)) return;
  const host = state.host;
  state.pending.add(key);
  renderAdapters();
  try {
    const result = await api(`${hostRoute(host)}/probe`, { method: 'POST', body: { adapter: item.id } });
    if (state.host === host) state.probes.set(item.id, result);
  } catch (error) {
    if (state.host === host) alertMessage(error.message);
  } finally {
    state.pending.delete(key);
    if (state.view) renderAdapters();
  }
}

function renderAdapters() {
  const grid = element('div', 'adapter-grid');
  for (const item of state.view.adapters) {
    const card = element('article', 'adapter-card');
    const heading = element('div', 'adapter-head');
    const badges = element('div', 'adapter-pills');
    const canRun = item.installed && !item.disabled;
    const availability = item.currentHost ? '当前主控' : item.disabled ? '已停用' : item.installed ? '已安装' : '未安装';
    badges.append(pill(availability, canRun ? 'ok' : 'muted'));
    const quotaLabel = { exhausted: '额度耗尽', unknown: '额度未知' }[item.quotaStatus];
    if (canRun && quotaLabel) badges.append(pill(quotaLabel));
    if (!item.disabled && item.installed) {
      badges.append(pill({ ok: '已登录', missing: '未登录', unknown: '登录未知' }[item.auth] || '登录未知'));
    }
    heading.append(element('h3', 'adapter-name', label(item.id)), badges);
    card.append(heading);
    if (item.cooldown) card.append(element('p', 'adapter-error-text', `冷却至 ${date(item.cooldown.until)}`));
    if (item.lastError) card.append(element('p', 'adapter-error-text', `最近错误 · ${ERRORS[item.lastError.kind] || '未知原因'}`));
    const row = element('div', 'probe-row');
    const busy = state.pending.has(`probe-${item.id}`);
    const run = button(busy ? '试跑中…' : '试跑', 'btn btn-sm btn-outline-secondary', () => probe(item));
    run.disabled = busy || !canRun;
    const last = state.probes.get(item.id);
    if (last) row.append(element('span', 'probe-result', last.ok ? `试跑通过 · ${duration(last.latencyMs)}` : `试跑失败 · ${ERRORS[last.errorKind] || '未知'}`));
    row.append(run);
    card.append(row);
    grid.append(card);
  }
  $('adapter-status-list').replaceChildren(grid);
}

function checks(value) {
  return value?.total ? `${value.passed}/${value.total} 通过` : '未提供';
}

function recordTable(rows, titles, rowCells) {
  const wrap = element('div', 'table-responsive');
  const table = element('table', 'table runs-table');
  const head = element('tr');
  head.append(...titles.map((title) => element('th', '', title)));
  const thead = element('thead');
  thead.append(head);
  const tbody = element('tbody');
  for (const row of rows) {
    const tr = element('tr');
    for (const value of rowCells(row)) {
      const cell = element('td');
      cell.append(value);
      tr.append(cell);
    }
    tbody.append(tr);
  }
  table.append(thead, tbody);
  wrap.append(table);
  return wrap;
}

async function showRun(run) {
  const host = state.host;
  const dialog = $('run-dialog');
  const body = $('run-dialog-body');
  const route = `${hostRoute(host)}/runs/${encodeURIComponent(run.id)}`;
  let closed = false;
  text('run-dialog-subtitle', run.id);
  body.replaceChildren(element('p', 'inline-state', '正在读取运行详情…'));
  dialog.showModal();
  const isCurrent = () => !closed && state.host === host && dialog.open;
  let timer;
  dialog.addEventListener('close', () => { closed = true; clearTimeout(timer); }, { once: true });

  async function refresh() {
    if (!isCurrent()) return;
    try {
      const detail = await api(route);
      if (!isCurrent()) return;
      const lines = [STATUSES[detail.status] || '未知', `验收 ${checks(detail.verification)}`];
      if (detail.errorKind) lines.push(ERRORS[detail.errorKind] || '未知原因');
      const summary = element('p', 'run-sub', lines.join(' · '));
      const parts = [summary];
      if (detail.stopState === 'requested') parts.push(element('p', 'run-sub', '正在停止 · 等待进程退出'));
      if (detail.stopState === 'unconfirmed') parts.push(element('p', 'run-sub', '停止未确认 · 请检查进程和工作区'));
      if (detail.stopState === 'confirmed' && detail.changedDuringRunCount !== null) {
        parts.push(element('p', 'run-sub', `已停止 · ${detail.changedDuringRunCount} 个文件在运行期间发生变化`));
      }
      if (detail.progress) {
        const { phase, lastActivityAt, deadlineAt, agentActivity } = detail.progress;
        const progress = [PHASES[phase]];
        if (Object.hasOwn(AGENT_ACTIVITY, agentActivity)) progress.push(`最近动作 ${AGENT_ACTIVITY[agentActivity]}`);
        if (lastActivityAt) progress.push(`最后输出 ${new Date(lastActivityAt).toLocaleTimeString('zh-CN')}`);
        if (deadlineAt) progress.push(`距时限 ${Math.max(0, Math.ceil((Date.parse(deadlineAt) - Date.now()) / 1000))} 秒`);
        parts.push(element('p', 'run-sub', progress.join(' · ')));
      }
      if (detail.canCancel) {
        const stop = button('停止运行', 'btn btn-sm btn-outline-danger', async () => {
          clearTimeout(timer);
          stop.disabled = true;
          try {
            await api(`${route}/cancel`, { method: 'POST', body: {} });
            await refresh();
          } catch (error) {
            if (isCurrent()) {
              body.append(element('p', 'ab-alert ab-alert-danger', error.message));
              timer = setTimeout(refresh, 3000);
            }
            stop.disabled = false;
          }
        });
        parts.push(stop);
      }
      parts.push(recordTable(detail.attempts, ['执行助手', '结果', '耗时', '验收', '错误类别'],
        (attempt) => [`${label(attempt.adapter)} · ${attempt.model || '—'}`, STATUSES[attempt.status] || '未知',
          duration(attempt.durationMs), checks(attempt.verification), ERRORS[attempt.errorKind] || '—']));
      for (const attempt of detail.attempts) {
        if (!attempt.candidateReport) continue;
        const report = element('details', 'run-candidate');
        report.append(element('summary', '', `查看报告 · 待复核（${label(attempt.adapter)}）`),
          element('pre', 'candidate-report', attempt.candidateReport));
        parts.push(report);
      }
      body.replaceChildren(...parts);
      if (['starting', 'running'].includes(detail.status)) timer = setTimeout(refresh, 3000);
    } catch (error) {
      if (isCurrent()) body.replaceChildren(element('p', 'ab-alert ab-alert-danger', error.message));
    }
  }
  await refresh();
}

function renderRuns() {
  const rows = state.view.runs;
  $('runs-list').replaceChildren(rows.length
    ? recordTable(rows, ['更新时间', '任务', '助手和模型', '状态', '耗时', '验收', '详情'], (run) => [
      date(run.updatedAt), `${MODES[run.mode]}${run.stageId ? ` · ${run.stageId}` : ''}`,
      `${label(run.adapter)} · ${run.model || '—'}`,
      pill(STATUSES[run.status] || '未知', run.status === 'succeeded' ? 'ok' : run.status === 'failed' ? 'danger' : 'muted'),
      duration(run.durationMs), checks(run.verification),
      button(run.hasCandidateReport ? '查看详情 · 有报告' : '查看详情', 'btn btn-sm btn-outline-secondary details-button', () => showRun(run)),
    ])
    : element('p', 'adapter-empty', '这个主控还没有运行记录。'));
}

async function loadHost(id, discard = false) {
  if (state.loading || state.saving) return;
  const selected = state.hosts.find((item) => item.id === id);
  if (!selected) return;
  if (discard && dirty() && !window.confirm('要舍弃未保存的配置吗？')) {
    $('host-select').value = state.host.id;
    return;
  }
  const changed = state.host?.id !== id;
  state.loading = true;
  controls();
  try {
    const view = await api(hostRoute(selected));
    if (changed) {
      state.probes.clear();
    }
    state.host = selected;
    state.view = view;
    state.draft = structuredClone(view.settings);
    state.conflict = false;
    $('host-select').value = id;
    text('host-card-title', selected.label);
    text('host-kind-pill', selected.host || '本机');
    text('host-state-pill', '已连接');
    text('host-bridge-home', selected.bridgeHome);
    text('host-revision', view.revision.slice(0, 8));
    text('host-loaded-at', date(new Date().toISOString()));
    $('host-shared-pill').hidden = !selected.sharedWith;
    $('host-shared-note').hidden = !selected.sharedWith;
    text('host-shared-pill', selected.sharedWith ? `共用 ${selected.sharedWith}` : '');
    text('host-shared-note', selected.sharedWith ? `此主控与 ${selected.sharedWith} 共用状态目录，保存会同时影响两者。` : '');
    $('dashboard').hidden = false;
    $('boot-state').hidden = true;
    $('fatal-state').hidden = true;
    $('app-alerts').replaceChildren();
    for (const mode of Object.keys(MODES)) renderPriority(mode);
    changeMode(state.mode);
    renderAdapters();
    renderRewards();
    renderRuns();
  } catch (error) {
    if (state.host) {
      $('host-select').value = state.host.id;
      alertMessage(error.message);
    } else showFatal(error.message, true);
  } finally {
    state.loading = false;
    controls();
  }
}

async function save() {
  if (state.saving || state.conflict || !dirty()) return;
  state.saving = true;
  const draftAtSave = JSON.stringify(state.draft);
  controls();
  try {
    const old = state.view.settings;
    const { revision, settings } = await api(`${hostRoute()}/settings`, {
      method: 'PUT', body: { revision: state.view.revision, settings: state.draft },
    });
    state.view = { ...state.view, revision, settings };
    if (draftAtSave === JSON.stringify(state.draft)) {
      state.draft = structuredClone(settings);
      if (JSON.stringify(old) !== JSON.stringify(settings)) {
        for (const mode of Object.keys(MODES)) renderPriority(mode);
      }
    }
    $('app-alerts').replaceChildren();
    text('host-revision', revision.slice(0, 8));
    notify('设置已保存，下一次派活生效。');
  } catch (error) {
    state.conflict = error.code === 'conflict';
    alertMessage(error.message, state.conflict ? 'warn' : 'danger');
  } finally {
    state.saving = false;
    controls();
  }
}

async function refreshRuns() {
  if (state.pending.has('history')) return;
  const host = state.host;
  state.pending.add('history');
  controls();
  try {
    const view = await api(hostRoute(host));
    if (state.host === host) {
      state.view = { ...state.view, runs: view.runs, recommendations: view.recommendations, adapters: view.adapters, rewards: view.rewards, reminder: view.reminder };
      renderRuns();
      renderRecommendation();
      renderAdapters();
      renderRewards();
    }
  } catch (error) {
    if (state.host === host) alertMessage(error.message);
  } finally {
    state.pending.delete('history');
    controls();
  }
}

async function rewardAction(action, item) {
  const key = `reward-${action}-${item.id}`;
  if (state.pending.has(key)) return;
  if (action === 'confirm' && !window.confirm(`只在官方客户端完成${item.label}的签到或领取后，才确认今天已完成。继续吗？`)) return;
  state.pending.add(key);
  renderRewards();
  try {
    const result = await api(`${hostRoute()}/rewards/${action}`, { method: 'POST', body: { platform: item.id } });
    if (action === 'open') {
      notify(result.foregrounded
        ? `已打开${item.appName}并置于前台，请在官方客户端内完成操作。`
        : `已请求打开${item.appName}；如窗口未出现在前台，请手动切换。`);
    } else {
      state.view.rewards = result;
      notify(action === 'confirm' ? '已记录今天的手动确认；这不是平台 API 成功回执。' : '已撤销今天的手动确认。');
    }
  } catch (error) {
    alertMessage(error.message);
  } finally {
    state.pending.delete(key);
    renderRewards();
  }
}

function renderRewards() {
  if (!state.view?.rewards) return;
  const view = state.view.rewards;
  const reminder = state.view.reminder || { supported: false, registered: false };
  text('rewards-day-pill', view.day);
  const grid = element('div', 'reward-grid');
  for (const item of view.items) {
    const card = element('article', 'reward-card');
    const head = element('div', 'reward-head');
    head.append(element('h3', 'reward-name', item.label), pill(item.confirmed ? '今日已手动确认' : '待官方操作', item.confirmed ? 'ok' : 'muted'));
    const actions = element('div', 'reward-actions');
    const busy = state.pending.has(`reward-open-${item.id}`);
    const open = button(busy ? '正在打开…' : '打开官方客户端', 'btn btn-sm btn-primary', () => rewardAction('open', item));
    open.disabled = busy;
    const confirmBusy = state.pending.has(`reward-confirm-${item.id}`) || state.pending.has(`reward-clear-${item.id}`);
    const confirm = button(item.confirmed ? '撤销今日确认' : '我已领取', 'btn btn-sm btn-outline-secondary', () => rewardAction(item.confirmed ? 'clear' : 'confirm', item));
    confirm.disabled = confirmBusy;
    actions.append(open, confirm);
    const rules = element('a', 'reward-rules', '官方规则');
    rules.href = item.officialUrl;
    rules.target = '_blank';
    rules.rel = 'noopener noreferrer';
    card.append(head,
      element('p', 'reward-rule', item.rule),
      element('p', 'reward-entry', `官方入口：${item.entry}`),
      element('p', 'reward-eligibility', `资格：${item.eligibility}`),
      actions,
      rules,
    );
    grid.append(card);
  }

  const panel = element('div', 'reminder-panel');
  const title = element('div', 'reminder-title');
  title.append(element('h3', '', '每日 Windows 提醒'), pill(
    !reminder.supported ? '当前系统不支持' : reminder.registered ? '计划任务已注册' : '计划任务未注册',
    reminder.registered ? 'ok' : 'muted',
  ));
  const form = element('form', 'reminder-form');
  form.id = 'reminder-form';
  const enabledLabel = element('label', 'form-check-label');
  const enabled = element('input', 'form-check-input');
  enabled.type = 'checkbox';
  enabled.checked = view.reminder.enabled;
  enabled.disabled = !reminder.supported;
  enabledLabel.append(enabled, document.createTextNode('每天提醒未手动确认的平台'));
  const timeLabel = element('label', 'reminder-time-label', '提醒时间');
  const time = element('input', 'form-control');
  time.type = 'time';
  time.value = view.reminder.time;
  time.disabled = !reminder.supported;
  timeLabel.htmlFor = 'reminder-time';
  time.id = 'reminder-time';
  const platforms = element('div', 'reminder-platforms');
  for (const item of view.items) {
    const labelNode = element('label', 'form-check-label');
    const checkbox = element('input', 'form-check-input');
    checkbox.type = 'checkbox';
    checkbox.value = item.id;
    checkbox.checked = view.reminder.platforms.includes(item.id);
    checkbox.disabled = !reminder.supported;
    labelNode.append(checkbox, document.createTextNode(item.label));
    platforms.append(labelNode);
  }
  const save = button('保存提醒设置', 'btn btn-sm btn-primary');
  save.type = 'submit';
  save.disabled = !reminder.supported || state.pending.has('reminder-save');
  form.append(enabledLabel, timeLabel, time, platforms, save);
  form.addEventListener('submit', saveReminder);
  panel.append(title,
    element('p', 'reminder-copy', '提醒只发送 Windows 通知；点击通知通过官方 URL Protocol 打开对应客户端。不会自动签到、领取或读取账号凭据。'),
    form,
  );
  $('rewards-body').replaceChildren(
    element('p', 'rewards-intro', '余额查询请使用 Pane 等成熟工具；这里只提供官方入口和每日提醒。'),
    grid,
    panel,
  );
}

async function saveReminder(event) {
  event.preventDefault();
  if (state.pending.has('reminder-save')) return;
  const form = $('reminder-form');
  const settings = {
    enabled: form.querySelector('input[type="checkbox"]').checked,
    time: $('reminder-time').value,
    platforms: [...form.querySelectorAll('.reminder-platforms input:checked')].map((node) => node.value),
  };
  state.pending.add('reminder-save');
  renderRewards();
  try {
    const saved = await api(`${hostRoute()}/rewards/reminder`, { method: 'POST', body: { settings } });
    state.view.rewards.reminder = { enabled: saved.enabled, time: saved.time, platforms: saved.platforms };
    state.view.reminder = { supported: true, registered: saved.registered };
    notify(saved.registered ? '每日提醒已注册。点击 Windows 通知会打开官方客户端。' : '每日提醒已关闭。');
  } catch (error) {
    alertMessage(error.message);
  } finally {
    state.pending.delete('reminder-save');
    renderRewards();
  }
}

function registryField(labelText, input, hint = '') {
  const field = element('label', 'registry-field');
  field.append(element('span', 'registry-field-label', labelText), input);
  if (hint) field.append(element('small', 'registry-field-hint', hint));
  return field;
}

function registryInput(value = '') {
  const input = element('input', 'form-control');
  input.value = value;
  input.autocomplete = 'off';
  return input;
}

function normalizeRegistryId(value) {
  const id = String(value || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)) throw new Error('ID 只能包含小写字母、数字、点、下划线或短横线。');
  return id;
}

function registryTextarea(value = '', rows = 3) {
  const input = element('textarea', 'form-control');
  input.rows = rows;
  input.spellcheck = false;
  input.value = value;
  return input;
}

function parseJsonArray(value, field) {
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) throw new Error();
    return parsed;
  } catch {
    throw new Error(`${field} 必须是 JSON 字符串数组。`);
  }
}

function openAgentDialog(definition = null) {
  const dialog = $('registry-dialog');
  text('registry-dialog-title', definition ? '编辑 Agent' : '添加 Agent');
  text('registry-dialog-subtitle', definition ? definition.id : 'ACP 优先；CLI 需输出 bridge-result-v1。');
  const form = element('form', 'registry-form');
  const id = registryInput(definition?.id || '');
  id.required = true;
  id.readOnly = !!definition;
  const labelInput = registryInput(definition?.label || '');
  labelInput.required = true;
  const transport = element('select', 'form-select');
  for (const [value, textValue] of [['acp', 'ACP v1'], ['cli', 'CLI']]) {
    const option = element('option', '', textValue);
    option.value = value;
    transport.append(option);
  }
  transport.value = definition?.transport || 'acp';
  const command = registryTextarea(JSON.stringify(definition?.command || [], null, 2), 3);
  command.required = true;
  const smoke = registryTextarea((definition?.models?.smoke || []).join('\n'), 2);
  smoke.required = true;
  const write = registryTextarea((definition?.models?.write || []).join('\n'), 2);
  const read = registryTextarea((definition?.models?.read || []).join('\n'), 2);
  const readCap = element('input', 'form-check-input');
  readCap.type = 'checkbox';
  readCap.checked = definition?.capabilities?.read !== false;
  const writeCap = element('input', 'form-check-input');
  writeCap.type = 'checkbox';
  writeCap.checked = definition?.capabilities?.write !== false;
  const acpModel = registryInput(definition?.acp?.modelOptionId || 'model');
  const acpEffort = registryInput(definition?.acp?.effortOptionId || '');
  const acpMode = registryInput(definition?.acp?.modeOptionId || '');
  const acpModeValue = registryInput(definition?.acp?.modeValue || '');
  const hostId = registryInput(definition?.hostId || '');
  const cliArgs = registryTextarea(JSON.stringify(definition?.cli?.args || [], null, 2), 3);
  const stdin = element('select', 'form-select');
  for (const [value, textValue] of [['prompt', '提示词通过 stdin'], ['null', '提示词通过 argv 模板']]) {
    const option = element('option', '', textValue);
    option.value = value;
    stdin.append(option);
  }
  stdin.value = definition?.stdin === null ? 'null' : definition?.stdin || 'prompt';
  const permissions = element('input', 'form-control');
  permissions.readOnly = true;
  permissions.value = transport.value === 'acp' ? 'workspace-v1' : 'agent-managed';
  transport.addEventListener('change', () => { permissions.value = transport.value === 'acp' ? 'workspace-v1' : 'agent-managed'; });
  const grid = element('div', 'registry-form-grid');
  grid.append(
    registryField('ID', id, '小写字母、数字、点、下划线或短横线；创建后不可修改。'),
    registryField('显示名称', labelInput),
    registryField('连接方式', transport),
    registryField('权限策略', permissions),
    registryField('宿主 ID（可选）', hostId, '如果此 Agent 同时是主控，填写对应主控 ID 以禁止自派活。'),
  );
  const sections = element('div', 'registry-form-sections');
  const commandSection = element('section', 'registry-form-section');
  commandSection.append(element('h3', '', '命令'), registryField('command', command, '例如 ["node", "C:/Tools/agent.mjs", "acp"]。不要填写 API Key。'));
  const modelSection = element('section', 'registry-form-section');
  modelSection.append(element('h3', '', '模型与能力'));
  const modelGrid = element('div', 'registry-form-grid');
  modelGrid.append(registryField('烟测模型（每行一个）', smoke), registryField('写任务模型', write), registryField('只读模型', read));
  const checks = element('div', 'registry-capabilities');
  const readLabel = element('label', 'form-check-label');
  readLabel.append(readCap, document.createTextNode('支持只读任务'));
  const writeLabel = element('label', 'form-check-label');
  writeLabel.append(writeCap, document.createTextNode('支持写任务'));
  checks.append(readLabel, writeLabel);
  modelSection.append(modelGrid, checks);
  const acpSection = element('section', 'registry-form-section');
  acpSection.append(element('h3', '', 'ACP 配置（可选）'));
  const acpGrid = element('div', 'registry-form-grid');
  acpGrid.append(
    registryField('model 配置项', acpModel),
    registryField('effort 配置项', acpEffort, '只有型号与档位分开时填写。'),
    registryField('mode 配置项', acpMode),
    registryField('mode 值', acpModeValue),
  );
  acpSection.append(acpGrid);
  const cliSection = element('section', 'registry-form-section');
  cliSection.append(element('h3', '', 'CLI 配置'));
  cliSection.append(
    registryField('argv 模板', cliArgs, '可用 {{model}}、{{prompt}}、{{cwd}}、{{mode}}；stdin 为 prompt 时不要包含 {{prompt}}。'),
    registryField('提示词传递', stdin),
    element('p', 'registry-field-hint', '输出 profile 固定为 bridge-result-v1：{"type":"result","ok":true,"text":"..."}。'),
  );
  sections.append(commandSection, modelSection, acpSection, cliSection);
  const actions = element('div', 'registry-form-actions');
  const cancel = button('取消', 'btn btn-outline-secondary', () => dialog.close());
  const save = button('保存定义', 'btn btn-primary');
  save.type = 'submit';
  actions.append(cancel, save);
  form.append(grid, sections, actions);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    save.disabled = true;
    try {
      const models = { smoke: smoke.value.split('\n').map((v) => v.trim()).filter(Boolean) };
      if (write.value.trim()) models.write = write.value.split('\n').map((v) => v.trim()).filter(Boolean);
      if (read.value.trim()) models.read = read.value.split('\n').map((v) => v.trim()).filter(Boolean);
      const isAcp = transport.value === 'acp';
      const definitionToSave = {
        id: normalizeRegistryId(id.value), label: labelInput.value.trim(), transport: transport.value,
        command: parseJsonArray(command.value, 'command'), models,
        capabilities: { read: readCap.checked, write: writeCap.checked },
        permissions: permissions.value,
      };
      if (hostId.value.trim()) definitionToSave.hostId = normalizeRegistryId(hostId.value);
      if (isAcp) {
        definitionToSave.acp = { modelOptionId: acpModel.value.trim() || 'model' };
        if (acpEffort.value.trim()) definitionToSave.acp.effortOptionId = acpEffort.value.trim();
        if (acpMode.value.trim() || acpModeValue.value.trim()) {
          definitionToSave.acp.modeOptionId = acpMode.value.trim();
          definitionToSave.acp.modeValue = acpModeValue.value.trim();
        }
      } else {
        definitionToSave.stdin = stdin.value === 'prompt' ? 'prompt' : null;
        definitionToSave.cli = { args: parseJsonArray(cliArgs.value || '[]', 'cli.args'), output: { profile: 'bridge-result-v1' } };
      }
      await registryApi('/agents', { method: 'POST', body: { definition: definitionToSave } });
      dialog.close();
      await loadRegistry();
      await loadHost(state.host.id);
      notify('Agent 定义已保存。');
    } catch (error) {
      alertMessage(error.message);
    } finally {
      save.disabled = false;
    }
  });
  $('registry-dialog-body').replaceChildren(form);
  dialog.showModal();
}

function openControllerDialog(definition = null) {
  const dialog = $('registry-dialog');
  text('registry-dialog-title', definition ? '编辑主控' : '添加主控');
  text('registry-dialog-subtitle', '主控需支持本机 stdio MCP，并使用独立状态目录。');
  const form = element('form', 'registry-form');
  const id = registryInput(definition?.id || '');
  id.required = true;
  id.readOnly = !!definition;
  const labelInput = registryInput(definition?.label || '');
  labelInput.required = true;
  const bridgeHome = registryInput(definition?.bridgeHome || '');
  bridgeHome.required = true;
  const actions = element('div', 'registry-form-actions');
  const cancel = button('取消', 'btn btn-outline-secondary', () => dialog.close());
  const save = button('保存定义', 'btn btn-primary');
  save.type = 'submit';
  actions.append(cancel, save);
  form.append(
    registryField('ID', id, '创建后不可修改。'),
    registryField('显示名称', labelInput),
    registryField('状态目录', bridgeHome, '必须是绝对路径；不要与执行工作区共用。'),
    actions,
  );
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    save.disabled = true;
    try {
      await registryApi('/controllers', { method: 'POST', body: { definition: { id: normalizeRegistryId(id.value), label: labelInput.value.trim(), bridgeHome: bridgeHome.value.trim() } } });
      dialog.close();
      await loadRegistry();
      await refreshHosts();
      notify('主控定义已保存。');
    } catch (error) {
      alertMessage(error.message);
    } finally {
      save.disabled = false;
    }
  });
  $('registry-dialog-body').replaceChildren(form);
  dialog.showModal();
}

async function loadRegistry() {
  try {
    state.registry = await registryApi('');
    renderRegistry();
  } catch (error) {
    alertMessage(error.message);
  }
}

function renderRegistry() {
  const registry = state.registry;
  if (!registry) return;
  $('registry-enabled').checked = registry.enabled;
  $('registry-enabled').disabled = false;
  text('registry-state-pill', registry.enabled ? '已启用' : '已关闭');
  $('registry-state-pill').className = `pill pill-${registry.enabled ? 'ok' : 'muted'}`;
  const list = element('div', 'registry-groups');
  for (const [kind, titleText, emptyText] of [['agents', '执行 Agent', '尚未添加自定义 Agent。'], ['controllers', '主控', '尚未添加自定义主控。']]) {
    const group = element('section', 'registry-group');
    group.append(element('h3', 'registry-group-title', titleText));
    const entries = Object.values(registry[kind] || {});
    if (!entries.length) {
      group.append(element('p', 'registry-empty', emptyText));
      list.append(group);
      continue;
    }
    for (const item of entries) {
      const row = element('div', 'registry-entry');
      const copy = element('div', 'registry-entry-copy');
      copy.append(element('strong', '', item.label), element('code', '', item.id));
      if (kind === 'agents') copy.append(element('span', 'registry-entry-meta', `${item.transport.toUpperCase()} · ${item.permissions} · 读${item.capabilities.read ? '✓' : '—'} / 写${item.capabilities.write ? '✓' : '—'}`));
      else copy.append(element('span', 'registry-entry-meta', item.bridgeHome));
      const actions = element('div', 'registry-entry-actions');
      actions.append(
        button('编辑', 'btn btn-sm btn-outline-secondary', () => kind === 'agents' ? openAgentDialog(item) : openControllerDialog(item)),
        button('删除', 'btn btn-sm btn-outline-danger', async () => {
          if (!window.confirm(`删除 ${item.label}？历史运行和日志会保留。`)) return;
          try {
            await registryApi(`/${kind}/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
            await loadRegistry();
            if (kind === 'agents') await loadHost(state.host.id);
            else await refreshHosts();
            notify('定义已删除。');
          } catch (error) {
            alertMessage(error.message);
          }
        }),
      );
      row.append(copy, actions);
      group.append(row);
    }
    list.append(group);
  }
  $('registry-list').replaceChildren(list);
}

async function refreshHosts() {
  const payload = await api('');
  state.hosts = payload.hosts;
  $('host-select').replaceChildren(...state.hosts.map((item) => {
    const option = element('option', '', item.label);
    option.value = item.id;
    return option;
  }));
  if (state.host && !state.hosts.some((item) => item.id === state.host.id) && state.hosts[0]) {
    await loadHost(state.hosts[0].id);
  } else if (state.host) {
    $('host-select').value = state.host.id;
  }
}

function showFatal(message, retry = false) {
  $('boot-state').hidden = true;
  $('fatal-state').hidden = false;
  text('fatal-message', message);
  $('fatal-retry').hidden = !retry;
}

async function start() {
  if (!token) {
    showFatal('请双击 open-console.cmd，使用启动器打开的页面。');
    return;
  }
  $('boot-state').hidden = false;
  $('fatal-state').hidden = true;
  try {
    state.hosts = (await api('')).hosts;
    await loadRegistry();
    if (!state.hosts.length) {
      $('empty-hosts').hidden = false;
      $('boot-state').hidden = true;
      return;
    }
    $('host-select').replaceChildren(...state.hosts.map((item) => {
      const option = element('option', '', item.label);
      option.value = item.id;
      return option;
    }));
    await loadHost(state.hosts[0].id);
  } catch (error) {
    showFatal(error.message, error.status !== 401);
  }
}

$('host-select').addEventListener('change', (event) => loadHost(event.target.value, true));
$('reload-button').addEventListener('click', () => loadHost(state.host.id, true));
$('save-button').addEventListener('click', save);
$('runs-refresh').addEventListener('click', refreshRuns);
$('low-quota-toggle').addEventListener('change', (event) => {
  state.draft.lowQuotaStages = event.target.checked;
  controls();
});
$('registry-add-agent').addEventListener('click', () => openAgentDialog());
$('registry-add-controller').addEventListener('click', () => openControllerDialog());
$('registry-enabled').addEventListener('change', async (event) => {
  const enabled = event.target.checked;
  event.target.disabled = true;
  try {
    await registryApi('/enabled', { method: 'POST', body: { enabled } });
    await loadRegistry();
    await refreshHosts();
    await loadHost(state.host.id);
    notify(enabled ? '自定义注册表已启用。' : '自定义注册表已关闭，已回到内置 Agent。');
  } catch (error) {
    event.target.checked = !enabled;
    alertMessage(error.message);
  } finally {
    event.target.disabled = false;
  }
});
$('fatal-retry').addEventListener('click', start);
$('empty-retry').addEventListener('click', () => location.reload());
for (const close of document.querySelectorAll('[data-close-dialog]')) {
  close.addEventListener('click', () => $(close.dataset.closeDialog).close());
}
for (const tab of document.querySelectorAll('[data-mode]')) {
  tab.addEventListener('click', () => changeMode(tab.dataset.mode));
  tab.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 'write' : event.key === 'End' ? 'read' : state.mode === 'write' ? 'read' : 'write';
    changeMode(next, true);
  });
}
window.addEventListener('beforeunload', (event) => {
  if (dirty()) {
    event.preventDefault();
    event.returnValue = '';
  }
});
await start();
