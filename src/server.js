import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scrapeProfile, testConnection } from './scraper.js';
import { loadConfig, loadScrapes, saveConfig, savePublicRecord, saveScrapes } from './store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(__dirname, '../public');
const port = Number(process.env.PORT) || 3000;
const host = process.env.HOST || '127.0.0.1';
const adminUser = process.env.ADMIN_USER || 'admin';
const adminPassword = process.env.ADMIN_PASSWORD || '';

if (process.env.NODE_ENV === 'production' && !adminPassword) {
  throw new Error('生产环境必须设置 ADMIN_PASSWORD，拒绝以未保护的管理后台启动。');
}

let config = await loadConfig();
const storedScrapes = await loadScrapes();
let scrapes = storedScrapes.map((run) => run.status === 'error' ? { ...run, error: friendlyError(run.error) } : run);
if (JSON.stringify(scrapes) !== JSON.stringify(storedScrapes)) await saveScrapes(scrapes);
const latestSuccessfulScrape = scrapes.find((run) => run.status === 'success');
if (latestSuccessfulScrape) await savePublicRecord(latestSuccessfulScrape);
let timer = null;
let state = {
  phase: 'idle',
  trigger: null,
  startedAt: null,
  attempt: 0,
  maxAttempts: null,
  retryAt: null,
  lastRunAt: scrapes[0]?.finishedAt || null,
  nextRunAt: null,
  lastError: scrapes[0]?.status === 'error' ? scrapes[0].error : null,
};

function friendlyError(error) {
  const message = String(error?.message || error || '未知错误').replace(/\u001b\[[0-9;]*m/g, '');
  if (/ERR_TIMED_OUT|Timeout .* exceeded|page\.goto:.*timed out/i.test(message)) {
    return '访问 X 超时。请检查当前网络能否打开 x.com，或稍后降低频率重试。';
  }
  if (/ERR_NAME_NOT_RESOLVED|ENOTFOUND|getaddrinfo/i.test(message)) {
    return '无法解析 x.com。请检查 DNS、代理或网络连接。';
  }
  if (/ERR_CONNECTION|ECONNRESET|ECONNREFUSED/i.test(message)) {
    return '与 X 的连接中断。请检查网络或代理后重试。';
  }
  if (/ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED/i.test(message)) {
    return '代理连接失败。请检查代理地址、端口和认证信息。';
  }
  return message.split('\nCall log:')[0].split('\n')[0].slice(0, 500);
}

function maskedProxy(value) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.hostname}${url.port ? `:${url.port}` : ''}`;
  } catch {
    return '已配置';
  }
}

function publicConfig() {
  const { cookie, proxyUrl, ...safe } = config;
  const environmentProxy = process.env.PROXY_URL || process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || '';
  const activeProxy = proxyUrl || environmentProxy;
  return {
    ...safe,
    hasCookie: Boolean(cookie || process.env.X_COOKIE),
    hasProxy: Boolean(activeProxy),
    proxyLabel: maskedProxy(activeProxy),
    proxySource: proxyUrl ? 'settings' : environmentProxy ? 'environment' : null,
  };
}

function json(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(body));
}

function safeEqual(left, right) {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function isAuthorized(request) {
  if (!adminPassword) return true;
  const header = request.headers.authorization || '';
  if (!header.startsWith('Basic ')) return false;
  try {
    const credentials = Buffer.from(header.slice(6), 'base64').toString('utf8');
    const separator = credentials.indexOf(':');
    if (separator < 0) return false;
    return safeEqual(credentials.slice(0, separator), adminUser)
      && safeEqual(credentials.slice(separator + 1), adminPassword);
  } catch {
    return false;
  }
}

function requiresAdmin(url) {
  return url.pathname === '/sys.html'
    || url.pathname === '/app.js'
    || url.pathname.startsWith('/api/');
}

function requestAuthentication(response) {
  response.writeHead(401, {
    'www-authenticate': 'Basic realm="Profile Pulse Admin", charset="UTF-8"',
    'cache-control': 'no-store',
    'content-type': 'text/plain; charset=utf-8',
  });
  response.end('需要管理员身份验证');
}

function shanghaiTimestamp(value) {
  if (!value) return null;
  const formatted = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(new Date(value));
  return `${formatted.replace(' ', 'T')}+08:00`;
}

function exportRecord(run) {
  return {
    ...run,
    timezone: 'Asia/Shanghai',
    startedAtLocal: shanghaiTimestamp(run.startedAt),
    finishedAtLocal: shanghaiTimestamp(run.finishedAt),
    posts: (run.posts || []).map((post) => ({
      ...post,
      publishedAtLocal: shanghaiTimestamp(post.publishedAt),
    })),
  };
}

function isBusy() {
  return state.phase === 'running' || state.phase === 'retrying';
}

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function parseJson(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 1_000_000) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

function validateSettings(input) {
  const url = new URL(String(input.profileUrl || config.profileUrl));
  if (!['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com'].includes(url.hostname.toLowerCase())) {
    throw new Error('目标必须是 x.com 或 twitter.com 用户主页');
  }
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts.length !== 1 || !/^[A-Za-z0-9_]{1,15}$/.test(parts[0])) throw new Error('请输入有效的 X 用户主页 URL');
  url.protocol = 'https:';
  url.hostname = 'x.com';
  url.search = '';
  url.hash = '';
  const intervalMinutes = Number(input.intervalMinutes);
  const maxPosts = Number(input.maxPosts);
  const maxRetries = Number(input.maxRetries);
  if (!Number.isFinite(intervalMinutes) || intervalMinutes < 5 || intervalMinutes > 10080) throw new Error('抓取间隔应在 5 分钟到 7 天之间');
  if (!Number.isInteger(maxPosts) || maxPosts < 1 || maxPosts > 100) throw new Error('单次抓取条数应为 1–100');
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 10) throw new Error('最大重试次数应为 0–10');
  let proxyUrl = config.proxyUrl;
  if (input.clearProxy) proxyUrl = '';
  else if (typeof input.proxyUrl === 'string' && input.proxyUrl.trim()) {
    const candidate = /^[a-z][a-z\d+.-]*:\/\//i.test(input.proxyUrl.trim())
      ? input.proxyUrl.trim()
      : `http://${input.proxyUrl.trim()}`;
    const proxy = new URL(candidate);
    if (!['http:', 'https:', 'socks5:'].includes(proxy.protocol)) throw new Error('代理仅支持 HTTP、HTTPS 或 SOCKS5');
    if (!proxy.hostname) throw new Error('请输入有效的代理地址');
    if (proxy.pathname !== '/' || proxy.search || proxy.hash) throw new Error('代理地址不能包含路径、查询参数或锚点');
    proxyUrl = proxy.toString().replace(/\/$/, '');
  }
  return {
    ...config,
    profileUrl: url.toString().replace(/\/$/, ''),
    intervalMinutes,
    maxPosts,
    maxRetries,
    scheduleEnabled: Boolean(input.scheduleEnabled),
    cookie: typeof input.cookie === 'string' && input.cookie.trim() ? input.cookie.trim() : config.cookie,
    proxyUrl,
    updatedAt: new Date().toISOString(),
  };
}

function scheduleNext() {
  clearTimeout(timer);
  timer = null;
  if (!config.scheduleEnabled) {
    state.nextRunAt = null;
    return;
  }
  const delay = config.intervalMinutes * 60_000;
  state.nextRunAt = new Date(Date.now() + delay).toISOString();
  timer = setTimeout(() => runScrape('schedule'), delay);
  timer.unref?.();
}

async function runScrape(trigger) {
  if (isBusy()) return { accepted: false, reason: '已有抓取任务正在运行' };
  const taskConfig = { ...config };
  const maxAttempts = taskConfig.maxRetries + 1;
  state = {
    ...state,
    phase: 'running',
    trigger,
    startedAt: new Date().toISOString(),
    attempt: 1,
    maxAttempts,
    retryAt: null,
    lastError: null,
    nextRunAt: null,
  };
  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      state = { ...state, phase: 'running', attempt, retryAt: null };
      try {
        const result = await scrapeProfile(taskConfig);
        result.attempts = attempt;
        result.maxRetries = taskConfig.maxRetries;
        scrapes.unshift(result);
        await saveScrapes(scrapes);
        await savePublicRecord(result);
        state = {
          ...state,
          phase: 'idle',
          trigger: null,
          startedAt: null,
          attempt: 0,
          maxAttempts: null,
          retryAt: null,
          lastRunAt: result.finishedAt,
          lastError: null,
        };
        return { accepted: true };
      } catch (error) {
        const errorMessage = friendlyError(error);
        if (attempt < maxAttempts) {
          const delayMs = Math.min(3_000 * (2 ** (attempt - 1)), 30_000);
          state = {
            ...state,
            phase: 'retrying',
            attempt,
            retryAt: new Date(Date.now() + delayMs).toISOString(),
            lastError: errorMessage,
          };
          await wait(delayMs);
          continue;
        }
        const failed = {
          id: crypto.randomUUID(),
          status: 'error',
          source: taskConfig.profileUrl,
          trigger,
          startedAt: state.startedAt,
          finishedAt: new Date().toISOString(),
          attempts: attempt,
          maxRetries: taskConfig.maxRetries,
          error: errorMessage,
        };
        scrapes.unshift(failed);
        await saveScrapes(scrapes);
        state = {
          ...state,
          phase: 'error',
          trigger: null,
          startedAt: null,
          attempt: 0,
          maxAttempts: null,
          retryAt: null,
          lastRunAt: failed.finishedAt,
          lastError: errorMessage,
        };
      }
    }
  } finally {
    scheduleNext();
  }
  return { accepted: true };
}

async function serveStatic(request, response) {
  const url = new URL(request.url, 'http://localhost');
  const requested = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const file = path.resolve(publicDir, requested);
  if (!file.startsWith(`${publicDir}${path.sep}`) && file !== path.join(publicDir, 'index.html')) return json(response, 404, { error: 'Not found' });
  try {
    if (!(await stat(file)).isFile()) throw new Error('not file');
    const extension = path.extname(file);
    const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml' };
    response.writeHead(200, {
      'content-type': types[extension] || 'application/octet-stream',
      ...(extension === '.json' ? { 'cache-control': 'no-store' } : {}),
    });
    response.end(await readFile(file));
  } catch {
    json(response, 404, { error: 'Not found' });
  }
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
  try {
    if (request.method === 'GET' && url.pathname === '/health') {
      return json(response, 200, { ok: true, phase: state.phase });
    }
    if (request.method === 'GET' && url.pathname === '/tibo.html') {
      response.writeHead(302, { location: '/', 'cache-control': 'no-store' });
      return response.end();
    }
    if (requiresAdmin(url) && !isAuthorized(request)) return requestAuthentication(response);
    if (request.method === 'GET' && url.pathname === '/api/dashboard') {
      return json(response, 200, { config: publicConfig(), state, scrapes: scrapes.slice(0, 12) });
    }
    if (request.method === 'PUT' && url.pathname === '/api/settings') {
      config = validateSettings(await parseJson(request));
      await saveConfig(config);
      scheduleNext();
      return json(response, 200, { config: publicConfig(), state });
    }
    if (request.method === 'POST' && url.pathname === '/api/scrape') {
      if (isBusy()) return json(response, 409, { error: '已有抓取任务正在运行' });
      runScrape('manual');
      return json(response, 202, { message: '抓取任务已启动' });
    }
    if (request.method === 'POST' && url.pathname === '/api/test-connection') {
      const input = await parseJson(request);
      const candidate = validateSettings({
        ...publicConfig(),
        profileUrl: input.profileUrl || config.profileUrl,
        intervalMinutes: config.intervalMinutes,
        maxPosts: config.maxPosts,
        maxRetries: config.maxRetries,
        scheduleEnabled: config.scheduleEnabled,
        proxyUrl: input.proxyUrl || '',
      });
      try {
        const result = await testConnection({ profileUrl: candidate.profileUrl, proxyUrl: candidate.proxyUrl });
        return json(response, 200, result);
      } catch (error) {
        return json(response, 502, { error: friendlyError(error) });
      }
    }
    if (request.method === 'DELETE' && url.pathname.startsWith('/api/scrapes/')) {
      if (isBusy()) return json(response, 409, { error: '当前采集尚未完成，请完成后再删除记录。' });
      const id = decodeURIComponent(url.pathname.slice('/api/scrapes/'.length));
      const index = scrapes.findIndex((run) => run.id === id);
      if (index < 0) return json(response, 404, { error: '采集记录不存在或已被删除。' });
      scrapes.splice(index, 1);
      await saveScrapes(scrapes);
      await savePublicRecord(scrapes.find((run) => run.status === 'success') || null);
      const latest = scrapes[0];
      state = {
        ...state,
        phase: state.phase === 'error' && latest?.status !== 'error' ? 'idle' : state.phase,
        lastRunAt: latest?.finishedAt || null,
        lastError: latest?.status === 'error' ? latest.error : null,
      };
      return json(response, 200, { deleted: true, id });
    }
    if (request.method === 'GET' && url.pathname === '/api/export') {
      if (isBusy()) return json(response, 409, { error: '当前采集尚未完成，暂不能导出。' });
      const latest = scrapes[0];
      if (!latest || latest.status !== 'success') {
        return json(response, 409, { error: '最新一条采集未完成，不能导出。' });
      }
      const localFinishedAt = shanghaiTimestamp(latest.finishedAt || new Date().toISOString());
      const timestamp = localFinishedAt.slice(0, 19).replaceAll('-', '').replace('T', '-').replaceAll(':', '');
      response.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': `attachment; filename="x-scrape-${timestamp}-${latest.id.slice(0, 8)}.json"`,
        'cache-control': 'no-store',
      });
      return response.end(JSON.stringify(exportRecord(latest), null, 2));
    }
    if (url.pathname.startsWith('/api/')) return json(response, 404, { error: 'Not found' });
    return serveStatic(request, response);
  } catch (error) {
    json(response, 400, { error: error.message || '请求失败' });
  }
});

scheduleNext();
server.listen(port, host, () => console.log(`X Profile Pulse → http://${host}:${port}`));

function shutdown() {
  clearTimeout(timer);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
