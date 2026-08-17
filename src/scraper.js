import { existsSync } from 'node:fs';
import os from 'node:os';
import { chromium } from 'playwright-core';

const chromeCandidates = process.platform === 'win32'
  ? [
      process.env.CHROME_PATH,
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      `${process.env.LOCALAPPDATA || ''}\\Google\\Chrome\\Application\\chrome.exe`,
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    ]
  : process.platform === 'darwin'
    ? [process.env.CHROME_PATH, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
    : [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];

function findBrowser() {
  const candidate = [...chromeCandidates, chromium.executablePath()].find((item) => item && existsSync(item));
  if (!candidate) throw new Error('未找到 Chrome/Edge。请通过 CHROME_PATH 指定浏览器路径。');
  return candidate;
}

function effectiveProxy(proxyUrl) {
  return proxyUrl
    || process.env.PROXY_URL
    || process.env.HTTPS_PROXY
    || process.env.https_proxy
    || process.env.HTTP_PROXY
    || process.env.http_proxy
    || '';
}

function playwrightProxy(proxyUrl) {
  const value = effectiveProxy(proxyUrl);
  if (!value) return undefined;
  const url = new URL(value);
  const proxy = {
    server: `${url.protocol}//${url.hostname}${url.port ? `:${url.port}` : ''}`,
  };
  if (url.username) proxy.username = decodeURIComponent(url.username);
  if (url.password) proxy.password = decodeURIComponent(url.password);
  return proxy;
}

async function launchBrowser(proxyUrl) {
  return chromium.launch({
    executablePath: findBrowser(),
    headless: true,
    proxy: playwrightProxy(proxyUrl),
    args: [
      '--disable-blink-features=AutomationControlled',
      '--lang=zh-CN',
      '--ignore-certificate-errors',
      ...(process.env.CHROME_NO_SANDBOX === '1' ? ['--no-sandbox', '--disable-setuid-sandbox'] : []),
    ],
  });
}

async function createContext(browser) {
  return browser.newContext({
    viewport: { width: 1280, height: 900 },
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    ignoreHTTPSErrors: true,
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  });
}

function parseCookieHeader(header) {
  if (!header?.trim()) return [];
  return header.split(';').map((part) => {
    const separator = part.indexOf('=');
    if (separator < 1) return null;
    return {
      name: part.slice(0, separator).trim(),
      value: part.slice(separator + 1).trim(),
      domain: '.x.com',
      path: '/',
      secure: true,
      sameSite: 'Lax',
    };
  }).filter(Boolean);
}

function compactCount(value) {
  if (!value) return 0;
  const match = value.replaceAll(',', '').match(/([\d.]+)\s*([KMB万亿]?)/i);
  if (!match) return 0;
  const factor = { K: 1e3, M: 1e6, B: 1e9, '万': 1e4, '亿': 1e8 }[match[2].toUpperCase?.() || match[2]] || 1;
  return Math.round(Number(match[1]) * factor);
}

function publishedAtFromSnowflake(id) {
  try {
    const timestamp = Number((BigInt(id) >> 22n) + 1288834974657n);
    return new Date(timestamp).toISOString();
  } catch {
    return null;
  }
}

export async function testConnection({ profileUrl, proxyUrl }) {
  const started = Date.now();
  const browser = await launchBrowser(proxyUrl);
  try {
    const context = await createContext(browser);
    const page = await context.newPage();
    const response = await page.goto(profileUrl, { waitUntil: 'commit', timeout: 20_000 });
    await page.waitForLoadState('domcontentloaded', { timeout: 10_000 }).catch(() => {});
    return {
      ok: true,
      status: response?.status() || null,
      finalUrl: page.url(),
      durationMs: Date.now() - started,
      viaProxy: Boolean(effectiveProxy(proxyUrl)),
    };
  } finally {
    await browser.close();
  }
}

export async function scrapeProfile({ profileUrl, maxPosts, cookie, proxyUrl }) {
  const startedAt = new Date();
  const browser = await launchBrowser(proxyUrl);

  try {
    const context = await createContext(browser);
    const cookies = parseCookieHeader(cookie || process.env.X_COOKIE);
    if (cookies.length) await context.addCookies(cookies);

    const page = await context.newPage();
    await page.goto(profileUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await page.waitForTimeout(3500);

    const handle = new URL(profileUrl).pathname.split('/').filter(Boolean)[0];
    const profile = await page.evaluate((fallbackHandle) => {
      const name = document.querySelector('h1')?.textContent?.trim() || fallbackHandle;
      const avatar = document.querySelector(`a[href="/${fallbackHandle}/photo"] img`)?.src
        || document.querySelector('main img[alt="user avatar"]')?.src
        || null;
      return { name, handle: fallbackHandle, avatar, bio: '' };
    }, handle);

    const pageText = (await page.locator('body').innerText().catch(() => '')).slice(0, 3000);
    const articleCount = await page.locator('article').count();
    const statusLinkCount = await page.locator('a[href*="/status/"]').count();
    const gated = /Log in|Sign up|登录|注册|Something went wrong|出错了/i.test(pageText)
      && articleCount === 0
      && statusLinkCount === 0;
    if (gated) {
      throw new Error('X 要求登录或限制了本次访问。请在设置中填写有效 Cookie 后重试。');
    }

    const seen = new Map();
    let unchangedRounds = 0;
    while (seen.size < maxPosts && unchangedRounds < 3) {
      const items = await page.locator('article').evaluateAll((articles, identity) => articles
        .filter((article) => !article.parentElement?.closest('article'))
        .map((article) => {
          const directMeta = (property) => article
            .querySelector(`:scope > meta[itemprop="${property}"]`)
            ?.getAttribute('content')
            ?.trim() || '';
          const statusLink = [...article.querySelectorAll('a[href*="/status/"]')]
            .find((node) => node.closest('article') === article
              && /\/status\/\d+/.test(node.getAttribute('href') || ''));
          const schemaUrl = directMeta('url');
          const href = statusLink?.getAttribute('href') || schemaUrl;
          const id = article.getAttribute('data-tweet-id')
            || directMeta('identifier')
            || href.match(/status\/(\d+)/)?.[1];
          if (!id) return null;

          const schemaMetric = (name) => [...article.querySelectorAll(':scope > [itemprop="interactionStatistic"]')]
            .find((node) => node.querySelector('meta[itemprop="name"]')?.getAttribute('content') === name)
            ?.querySelector('meta[itemprop="userInteractionCount"]')
            ?.getAttribute('content') || '';
          const visibleMetric = (labels) => {
            const button = [...article.querySelectorAll('button[aria-label]')].find((node) => {
              if (node.closest('article') !== article) return false;
              const label = (node.getAttribute('aria-label') || '').toLowerCase();
              return labels.some((candidate) => label === candidate || label.startsWith(`${candidate} `));
            });
            return button?.parentElement?.innerText || '';
          };

          const schemaText = directMeta('text');
          const clone = article.cloneNode(true);
          clone.querySelectorAll('article, button, svg, img, meta, [itemprop="interactionStatistic"]')
            .forEach((node) => node.remove());
          clone.querySelectorAll('a').forEach((node) => {
            try {
              const pathname = new URL(node.href, location.origin).pathname;
              const isProfileHeader = pathname.toLowerCase() === `/${identity.handle.toLowerCase()}`;
              const isStatusMeta = pathname.includes(`/status/${id}`);
              if (isProfileHeader || isStatusMeta) node.remove();
            } catch {}
          });
          const visibleText = (clone.innerText || '')
            .split('\n')
            .map((line) => line.trim())
            .filter((line) => line && line !== '·' && line !== identity.name && line !== `@${identity.handle}`)
            .join('\n')
            .trim();
          const schemaImages = [...article.querySelectorAll('[itemprop="image"] meta[itemprop="contentUrl"]')]
            .filter((node) => node.closest('article') === article)
            .map((node) => node.getAttribute('content'));
          const visibleImages = [...article.querySelectorAll(`a[href*="/status/${id}/photo/"] img`)]
            .filter((node) => node.closest('article') === article)
            .map((node) => node.src);

          return {
            id,
            url: schemaUrl || new URL(href.split('?')[0], location.origin).href,
            text: schemaText || visibleText,
            publishedAt: directMeta('datePublished') || article.querySelector('time')?.getAttribute('datetime') || null,
            images: [...new Set([...schemaImages, ...visibleImages].filter(Boolean))],
            metricsRaw: {
              replies: schemaMetric('Replies') || visibleMetric(['reply', '回复']),
              reposts: schemaMetric('Retweets') || visibleMetric(['repost', 'retweet', '转发']),
              likes: schemaMetric('Likes') || visibleMetric(['like', '喜欢']),
              views: schemaMetric('Views') || visibleMetric(['view count', 'views', '查看']),
            },
          };
        })
        .filter(Boolean), profile);

      const before = seen.size;
      for (const item of items) seen.set(item.id, item);
      unchangedRounds = seen.size === before ? unchangedRounds + 1 : 0;
      if (seen.size < maxPosts) {
        await page.mouse.wheel(0, 1800);
        await page.waitForTimeout(1200);
      }
    }

    const posts = [...seen.values()].slice(0, maxPosts).map((post) => ({
      ...post,
      publishedAt: post.publishedAt || publishedAtFromSnowflake(post.id),
      metrics: {
        replies: compactCount(post.metricsRaw.replies),
        reposts: compactCount(post.metricsRaw.reposts),
        likes: compactCount(post.metricsRaw.likes),
        views: compactCount(post.metricsRaw.views),
      },
      metricsRaw: undefined,
    }));

    if (!posts.length) throw new Error('页面已打开，但没有识别到公开帖子。账号可能受保护、没有帖子或页面结构已变化。');
    return {
      id: crypto.randomUUID(),
      status: 'success',
      source: profileUrl,
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt.getTime(),
      profile,
      postCount: posts.length,
      posts,
      accessMode: cookies.length ? 'authenticated' : 'public',
      publicTimelineLimited: cookies.length === 0 && posts.length < maxPosts,
      host: os.hostname(),
      networkMode: effectiveProxy(proxyUrl) ? 'proxy' : 'direct',
    };
  } finally {
    await browser.close();
  }
}
