import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { loadConfig } from '../src/store.js';

const config = await loadConfig();
const outputDir = path.resolve(process.cwd(), 'output/playwright');
const screenshotPath = path.join(outputDir, 'x-headless-current.png');
const metadataPath = path.join(outputDir, 'x-headless-current.json');

const candidates = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  `${process.env.LOCALAPPDATA || ''}\\Google\\Chrome\\Application\\chrome.exe`,
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const executablePath = candidates.find((candidate) => candidate && existsSync(candidate));
if (!executablePath) throw new Error('未找到本机 Chrome/Edge');

function proxyOptions(value) {
  if (!value) return undefined;
  const url = new URL(value);
  const proxy = { server: `${url.protocol}//${url.hostname}${url.port ? `:${url.port}` : ''}` };
  if (url.username) proxy.username = decodeURIComponent(url.username);
  if (url.password) proxy.password = decodeURIComponent(url.password);
  return proxy;
}

function cookiesFromHeader(header) {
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

await mkdir(outputDir, { recursive: true });
const activeProxy = config.proxyUrl
  || process.env.PROXY_URL
  || process.env.HTTPS_PROXY
  || process.env.https_proxy
  || process.env.HTTP_PROXY
  || process.env.http_proxy
  || '';

const browser = await chromium.launch({
  executablePath,
  headless: true,
  proxy: proxyOptions(activeProxy),
  args: [
    '--disable-blink-features=AutomationControlled',
    '--lang=zh-CN',
    '--ignore-certificate-errors',
  ],
});

let navigationError = null;
try {
  const context = await browser.newContext({
    viewport: { width: 1365, height: 768 },
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    ignoreHTTPSErrors: true,
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  });
  const cookies = cookiesFromHeader(config.cookie || process.env.X_COOKIE);
  if (cookies.length) await context.addCookies(cookies);

  const page = await context.newPage();
  try {
    await page.goto(config.profileUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  } catch (error) {
    navigationError = String(error.message || error).split('\nCall log:')[0].split('\n')[0];
  }
  await page.waitForTimeout(1000);
  const diagnostics = await page.evaluate(() => ({
    articleCount: document.querySelectorAll('article').length,
    tweetArticleCount: document.querySelectorAll('article[data-testid="tweet"]').length,
    tweetTextCount: document.querySelectorAll('[data-testid="tweetText"]').length,
    statusLinkCount: document.querySelectorAll('a[href*="/status/"]').length,
    cellCount: document.querySelectorAll('[data-testid="cellInnerDiv"]').length,
    bodyHasLogin: /Log in|Sign up|登录|注册/i.test(document.body?.innerText || ''),
    bodyTextStart: (document.body?.innerText || '').slice(0, 500),
  }));
  await page.screenshot({ path: screenshotPath, fullPage: true });

  const metadata = {
    capturedAt: new Date().toISOString(),
    requestedUrl: config.profileUrl,
    finalUrl: page.url(),
    title: await page.title().catch(() => ''),
    navigationError,
    viewport: { width: 1365, height: 768 },
    headless: true,
    hasProxy: Boolean(activeProxy),
    hasCookie: Boolean(cookies.length),
    diagnostics,
    browser: executablePath,
    screenshot: screenshotPath,
  };
  await writeFile(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify(metadata, null, 2));
} finally {
  await browser.close();
}
