import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const dataDir = path.resolve(process.cwd(), '.data');
const configPath = path.join(dataDir, 'config.json');
const scrapesPath = path.join(dataDir, 'scrapes.json');
const publicRecordPath = path.resolve(process.cwd(), 'public/records/latest.json');

export const defaultConfig = {
  profileUrl: 'https://x.com/thsottiaux',
  intervalMinutes: 30,
  maxPosts: 20,
  maxRetries: 2,
  scheduleEnabled: true,
  cookie: '',
  proxyUrl: '',
  updatedAt: null,
};

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return fallback;
    throw error;
  }
}

async function atomicWrite(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await rename(temporary, file);
}

export async function loadConfig() {
  return { ...defaultConfig, ...(await readJson(configPath, {})) };
}

export async function saveConfig(config) {
  await atomicWrite(configPath, config);
}

export async function loadScrapes() {
  return readJson(scrapesPath, []);
}

export async function saveScrapes(scrapes) {
  await atomicWrite(scrapesPath, scrapes.slice(0, 30));
}

export async function savePublicRecord(run) {
  if (!run) {
    await rm(publicRecordPath, { force: true });
    return;
  }
  await atomicWrite(publicRecordPath, {
    schemaVersion: 1,
    id: run.id,
    generatedAt: new Date().toISOString(),
    source: run.source,
    collectedAt: run.finishedAt,
    profile: run.profile,
    postCount: run.postCount,
    posts: run.posts,
  });
}
