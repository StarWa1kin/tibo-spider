const $ = (selector) => document.querySelector(selector);
const form = $('#settings-form');
const scrapeButton = $('#scrape-now');
const exportButton = $('#export-json');
let dashboard = null;
let poller = null;
let toastTimer = null;

const escapeHtml = (value = '') => String(value).replace(/[&<>'"]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[character]);
const fmt = (date) => date ? new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(new Date(date)) : '—';
const duration = (ms) => ms ? `${(ms / 1000).toFixed(1)}s` : '—';

function notify(message, isError = false) {
  const toast = $('#toast');
  toast.textContent = message;
  toast.style.background = isError ? '#9f2d21' : '';
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 2800);
}

async function api(url, options) {
  const response = await fetch(url, options);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || '请求失败');
  return body;
}

function fillSettings(config) {
  if (form.dataset.filled) return;
  $('#profile-url').value = config.profileUrl;
  $('#interval').value = config.intervalMinutes;
  $('#max-posts').value = config.maxPosts;
  $('#max-retries').value = config.maxRetries;
  $('#schedule-enabled').checked = config.scheduleEnabled;
  $('#cookie-state').textContent = config.hasCookie ? '已保存 Cookie · 留空不会覆盖' : '未设置 · 使用公开访问模式';
  $('#proxy-state').textContent = config.hasProxy
    ? `已启用 ${config.proxyLabel || '代理'} · 留空不会覆盖`
    : '未配置 · 当前使用直连';
  $('#clear-proxy').hidden = !config.hasProxy || config.proxySource === 'environment';
  form.dataset.filled = 'true';
}

function renderRuns(scrapes) {
  const container = $('#runs');
  if (!scrapes.length) {
    container.innerHTML = '<div class="empty"><div class="empty-radar"><i></i><i></i><i></i></div><h3>等待第一轮信号</h3><p>保存设置后，点击“立即采集”。</p></div>';
    return;
  }
  container.innerHTML = scrapes.map((run, index) => {
    const success = run.status === 'success';
    const posts = (run.posts || []).map((post) => `
      <div class="post">
        <time>${fmt(post.publishedAt)}</time>
        <p>${escapeHtml(post.text || '[媒体内容]')}</p>
        <a href="${escapeHtml(post.url)}" target="_blank" rel="noreferrer" aria-label="打开帖子">↗</a>
      </div>`).join('');
    return `<article class="run-card ${success ? '' : 'error'} ${index === 0 && success ? 'open' : ''}" data-run-id="${escapeHtml(run.id)}" style="animation-delay:${Math.min(index * 45, 250)}ms">
      <div class="run-header">
        <button class="run-summary" type="button" aria-expanded="${index === 0 && success}">
          <span class="run-index">${success ? String(index + 1).padStart(2, '0') : '!'}</span>
          <span class="run-info"><strong>${success ? `${escapeHtml(run.profile?.name || run.profile?.handle || 'X Profile')} 的采样` : '采集未完成'}</strong><small>${fmt(run.finishedAt)} · ${success ? duration(run.durationMs) : escapeHtml(run.trigger || 'manual')} · 尝试 ${run.attempts || 1} 次 · ID ${escapeHtml(run.id?.slice(0, 8) || '—')}</small></span>
          <span class="run-count"><b>${success ? run.postCount : '0'}</b><small>POSTS</small></span>
          <span class="chevron">+</span>
        </button>
        <button class="delete-run" type="button" aria-label="删除这条采集记录" title="删除记录">删除</button>
      </div>
      ${success ? `<div class="post-list">${posts}</div>` : `<div class="error-detail">${escapeHtml(run.error)}</div>`}
    </article>`;
  }).join('');
  container.querySelectorAll('.run-summary').forEach((summary) => {
    const toggle = () => {
      const card = summary.closest('.run-card');
      card.classList.toggle('open');
      summary.setAttribute('aria-expanded', String(card.classList.contains('open')));
    };
    summary.addEventListener('click', toggle);
  });
  container.querySelectorAll('.delete-run').forEach((button) => {
    button.addEventListener('click', async () => {
      const card = button.closest('.run-card');
      if (!window.confirm('删除这条采集记录？删除后无法恢复。')) return;
      button.disabled = true;
      try {
        await api(`/api/scrapes/${encodeURIComponent(card.dataset.runId)}`, { method: 'DELETE' });
        notify('采集记录已删除');
        await refresh(true);
      } catch (error) {
        button.disabled = false;
        notify(error.message, true);
      }
    });
  });
}

function render(data) {
  dashboard = data;
  fillSettings(data.config);
  const handle = new URL(data.config.profileUrl).pathname.split('/').filter(Boolean)[0];
  $('#target-handle').textContent = `@${handle}`;
  $('#target-link').href = data.config.profileUrl;
  const running = data.state.phase === 'running' || data.state.phase === 'retrying';
  const latestRun = data.scrapes[0];
  $('#run-status').textContent = data.state.phase === 'retrying'
    ? `等待重试 · ${data.state.attempt}/${data.state.maxAttempts}`
    : data.state.phase === 'running'
      ? `正在采集 · ${data.state.attempt}/${data.state.maxAttempts}`
      : data.state.phase === 'error'
        ? '重试次数已用完'
        : data.config.scheduleEnabled ? '定时任务在线' : '仅手动模式';
  $('#last-run').textContent = fmt(data.state.lastRunAt);
  $('#next-run').textContent = data.config.scheduleEnabled ? fmt(data.state.nextRunAt) : '已暂停';
  const latestSuccess = data.scrapes.find((run) => run.status === 'success');
  $('#latest-count').textContent = latestSuccess?.postCount || 0;
  scrapeButton.disabled = running;
  scrapeButton.querySelector('b').textContent = running ? '采集中…' : '立即采集';
  exportButton.disabled = running || latestRun?.status !== 'success';
  exportButton.title = running
    ? '当前采集尚未完成，暂不能导出'
    : latestRun?.status === 'success'
      ? '仅导出最新一条成功采集数据'
      : '最新采集未完成，不能导出';
  renderRuns(data.scrapes);
  document.querySelectorAll('.delete-run').forEach((button) => { button.disabled = running; });
  const banner = $('#error-banner');
  banner.hidden = !data.state.lastError;
  banner.textContent = data.state.lastError ? `最近错误：${data.state.lastError}` : '';
}

async function refresh(silent = false) {
  try { render(await api('/api/dashboard')); }
  catch (error) { if (!silent) notify(error.message, true); }
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const body = {
    profileUrl: $('#profile-url').value,
    intervalMinutes: Number($('#interval').value),
    maxPosts: Number($('#max-posts').value),
    maxRetries: Number($('#max-retries').value),
    scheduleEnabled: $('#schedule-enabled').checked,
    cookie: $('#cookie').value,
    proxyUrl: $('#proxy-url').value,
  };
  try {
    const result = await api('/api/settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    form.dataset.filled = '';
    $('#cookie').value = '';
    $('#proxy-url').value = '';
    render({ ...dashboard, ...result, scrapes: dashboard.scrapes });
    notify('设置已保存');
  } catch (error) { notify(error.message, true); }
});

$('#test-proxy').addEventListener('click', async () => {
  const button = $('#test-proxy');
  const state = $('#proxy-state');
  button.disabled = true;
  button.textContent = '测试中…';
  state.textContent = '正在通过 Chrome 连接 X…';
  try {
    const result = await api('/api/test-connection', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ profileUrl: $('#profile-url').value, proxyUrl: $('#proxy-url').value }),
    });
    state.textContent = `连接成功 · HTTP ${result.status || 'OK'} · ${(result.durationMs / 1000).toFixed(1)} 秒`;
    notify('X 网络连接正常');
  } catch (error) {
    state.textContent = error.message;
    notify(error.message, true);
  } finally {
    button.disabled = false;
    button.textContent = '测试连接';
  }
});

$('#clear-proxy').addEventListener('click', async () => {
  try {
    const body = {
      profileUrl: $('#profile-url').value,
      intervalMinutes: Number($('#interval').value),
      maxPosts: Number($('#max-posts').value),
      maxRetries: Number($('#max-retries').value),
      scheduleEnabled: $('#schedule-enabled').checked,
      clearProxy: true,
    };
    const result = await api('/api/settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    form.dataset.filled = '';
    render({ ...dashboard, ...result, scrapes: dashboard.scrapes });
    notify('已清除代理设置');
  } catch (error) { notify(error.message, true); }
});

scrapeButton.addEventListener('click', async () => {
  try {
    await api('/api/scrape', { method: 'POST' });
    notify('采集任务已启动');
    await refresh(true);
  } catch (error) { notify(error.message, true); }
});

exportButton.addEventListener('click', async () => {
  exportButton.disabled = true;
  try {
    const response = await fetch('/api/export');
    if (!response.ok) {
      const body = await response.json();
      throw new Error(body.error || '导出失败');
    }
    const blob = await response.blob();
    const disposition = response.headers.get('content-disposition') || '';
    const filename = disposition.match(/filename="([^"]+)"/)?.[1] || 'x-latest-scrape.json';
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(url);
    notify('已导出最新采集数据');
  } catch (error) {
    notify(error.message, true);
  } finally {
    const latestRun = dashboard?.scrapes?.[0];
    const running = dashboard?.state?.phase === 'running' || dashboard?.state?.phase === 'retrying';
    exportButton.disabled = running || latestRun?.status !== 'success';
  }
});

$('#toggle-cookie').addEventListener('click', () => {
  const input = $('#cookie');
  input.type = input.type === 'password' ? 'text' : 'password';
  $('#toggle-cookie').textContent = input.type === 'password' ? '显示' : '隐藏';
});
$('#cookie-help').addEventListener('click', () => $('#cookie-dialog').showModal());
$('.dialog-close').addEventListener('click', () => $('#cookie-dialog').close());
$('#cookie-dialog').addEventListener('click', (event) => { if (event.target === $('#cookie-dialog')) $('#cookie-dialog').close(); });

setInterval(() => { $('#clock').textContent = new Date().toLocaleTimeString('zh-CN', { hour12: false }); }, 1000);
poller = setInterval(() => refresh(true), 2500);
refresh();
