import { mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, existsSync, rmSync } from 'node:fs';
import path from 'node:path';

const POLL_MS = 1000;
const open = new Set(); // login files whose window is still open in this process

// One saved login per site (host and port), so every page of the site uses it.
export function loginFile(dataDir, url) {
  const u = new URL(url);
  if (!/^https?:$/.test(u.protocol)) throw new Error('Only http(s) websites can be logged in to.');
  return path.join(dataDir, 'logins', `${u.host.toLowerCase().replace(/[^a-z0-9.-]/g, '_')}.json`);
}

const cookieCovers = (domain, host) => {
  const d = String(domain ?? '').replace(/^\./, '').toLowerCase();
  return Boolean(d) && (host === d || host.endsWith(`.${d}`));
};

function readState(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

// The login saved for this site, or else the newest one holding cookies for it: logging in at
// www.example.com may end on app.example.net, so that is where its cookies live.
function savedLoginFor(dataDir, url) {
  const file = loginFile(dataDir, url);
  if (existsSync(file)) return file;
  const dir = path.dirname(file);
  if (!existsSync(dir)) return undefined;
  const host = new URL(url).hostname.toLowerCase();
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => path.join(dir, f))
    .filter((f) => (readState(f)?.cookies ?? []).some((c) => cookieCovers(c.domain, host)))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
}

export function withLogin(proto, dataDir) {
  if (!proto.url) return proto;
  const file = savedLoginFor(dataDir, proto.url);
  return file ? { ...proto, login: file } : proto;
}

export function forgetLogin(dataDir, url) {
  const file = savedLoginFor(dataDir, url);
  if (!file) return false;
  rmSync(file);
  return true;
}

export const isLoginOpen = (file) => open.has(file);

// Loads a saved login (Playwright storage state) into a page before it navigates.
export async function applyLogin(page, file) {
  const state = readState(file);
  if (!state) throw new Error('The saved login for this website is missing or damaged. Log in again.');
  await page.context().addCookies(state.cookies ?? []);
  const origins = (state.origins ?? []).filter((o) => o.localStorage?.length);
  if (origins.length) {
    await page.addInitScript((list) => {
      const o = list.find((x) => x.origin === location.origin);
      if (o) for (const { name, value } of o.localStorage) localStorage.setItem(name, value);
    }, origins);
  }
}

function save(file, state) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // The cookies are as good as a password for as long as the session lasts: owner-only.
  writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
}

// Opens a visible browser at `url` for the person to log in by hand (SSO included). When they close
// the last tab, the session is saved to `file`. Returns at once; `done` settles once it is saved.
export async function openLoginWindow(url, file, channel, { headless = false, pollMs = POLL_MS } = {}) {
  if (open.has(file)) throw new Error('A login window for this website is already open. Log in there, then close it.');
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless, ...(channel ? { channel } : {}) });
  open.add(file);
  const context = await browser.newContext({ viewport: null });
  let last = await context.storageState();
  const timer = setInterval(() => context.storageState().then((s) => { last = s; }, () => {}), pollMs);
  let finish;
  const done = new Promise((resolve, reject) => {
    finish = async () => {
      if (!open.has(file)) return;
      clearInterval(timer);
      try {
        last = await context.storageState().catch(() => last);
        save(file, last);
        resolve(file);
      } catch (e) {
        reject(e);
      } finally {
        open.delete(file);
        await browser.close().catch(() => {});
      }
    };
  });
  done.catch(() => {}); // the caller may never await it; errors still reach anyone who does
  const watch = (p) => p.on('close', () => { if (context.pages().length === 0) finish(); });
  context.on('page', watch);
  browser.on('disconnected', () => finish());
  const page = await context.newPage();
  await page.goto(url).catch(() => {}); // a slow or failing first load is the person's to retry in the window
  return { page, done };
}
