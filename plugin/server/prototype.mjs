import { mkdirSync, readdirSync, statSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { homedir, release as osRelease } from 'node:os';
import { applyLogin } from './login.mjs';

const SEARCH_FOLDERS = ['Downloads', 'Desktop', 'Documents'];
const MAX_RESULTS = 10;
const MAX_DEPTH = 2;
const ACTION_TIMEOUT_MS = 8000;
const MAX_ELEMENTS = 150;
const MARK = 'data-walkthrough-i';
const ORIGIN = 'http://prototype.test';
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.json': 'application/json', '.woff2': 'font/woff2',
};

function walk(dir, depth, out, exts) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (depth < MAX_DEPTH) walk(full, depth + 1, out, exts);
    } else if (e.isFile() && exts.includes(path.extname(e.name).toLowerCase())) {
      out.push({ path: full, modified: statSync(full).mtimeMs });
    }
  }
}

const WINDOWS_SHARED_PROFILES = new Set(['public', 'default', 'default user', 'all users']);

// The home folders to search. Inside WSL a person's Downloads, Desktop and Documents are on the Windows
// side (C: is mounted at /mnt/c), so the Windows profile folders are searched as well as the Linux home.
// WSL is recognised by its kernel release, which contains "microsoft" (WSL 2) or "Microsoft" (WSL 1).
export function searchHomes(home, { release = osRelease(), usersDir = '/mnt/c/Users' } = {}) {
  if (!/microsoft/i.test(release)) return [home];
  let profiles = [];
  try {
    profiles = readdirSync(usersDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !WINDOWS_SHARED_PROFILES.has(e.name.toLowerCase()))
      .map((e) => path.posix.join(usersDir, e.name));
  } catch {
    // no Windows drive mounted here: the Linux home is all there is
  }
  return [home, ...profiles];
}

// Depth counts folders below Downloads/Desktop/Documents: files up to two folders down are found.
// `homes` is one home folder or a list of them.
export function findFiles(query, homes, extensions) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const found = [];
  for (const home of [].concat(homes)) {
    for (const f of SEARCH_FOLDERS) walk(path.join(home, f), 1, found, extensions);
  }
  return found
    .filter((f) => words.every((w) => path.basename(f.path).toLowerCase().includes(w)))
    .sort((a, b) => b.modified - a.modified)
    .slice(0, MAX_RESULTS);
}

export function findPrototypes(query, homes) {
  return findFiles(query, homes, ['.html']);
}

export const RECORDING_EXTENSIONS = ['.m4a', '.mp3', '.wav', '.aac', '.ogg', '.webm', '.mp4', '.mov', '.m4v', '.qta'];

export function savePrototype(dataDir, name, html) {
  if (!name || /[/\\]|\.\./.test(name)) throw new Error(`Invalid prototype name "${name}": no slashes or "..".`);
  const dir = path.join(dataDir, 'prototypes');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name.toLowerCase().endsWith('.html') ? name : `${name}.html`);
  writeFileSync(file, html);
  return file;
}

export function resolvePrototype({ path: given, url } = {}, exists = existsSync) {
  if (url) {
    if (!/^https?:\/\//i.test(url)) throw new Error('Only http(s) URLs are supported.');
    return { url };
  }
  if (!given) throw new Error('Give a path or a url.');
  const p = /^~[\\/]/.test(given) ? path.join(homedir(), given.slice(2)) : given;
  const p_ = /^[A-Za-z]:[\\/]|^\\\\/.test(p) ? path.win32 : path;
  if (!p_.isAbsolute(p) || !exists(p)) throw new Error(`Couldn't find the prototype file at ${p}`);
  return { root: p_.dirname(p), entry: p_.basename(p) };
}

export async function servePrototype(page, proto) {
  if (proto.url) {
    if (proto.login) await applyLogin(page, proto.login);
    return proto.url;
  }
  const root = path.resolve(proto.root);
  await page.route(`${ORIGIN}/**`, async (route) => {
    let file;
    try {
      const rel = decodeURIComponent(new URL(route.request().url()).pathname);
      file = path.resolve(root, `.${rel}`);
    } catch {
      return route.fulfill({ status: 404, body: 'Not found' });
    }
    if (!file.startsWith(root + path.sep) || !existsSync(file) || !statSync(file).isFile()) {
      return route.fulfill({ status: 404, body: 'Not found' });
    }
    return route.fulfill({
      status: 200,
      contentType: TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
      body: readFileSync(file),
    });
  });
  return `${ORIGIN}/${proto.entry.split(/[\\/]/).map(encodeURIComponent).join('/')}`;
}

// Runs in the page. Marks each visible control with MARK and returns its candidate selectors, most readable first.
function listElements([max, mark]) {
  const q = (s) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const sel = 'button, a[href], input, select, textarea, [role=button], [role=tab]';
  const out = [];
  for (const el of document.querySelectorAll(sel)) {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    if (!r.width || !r.height || cs.visibility === 'hidden' || cs.display === 'none') continue;
    const clean = (v) => (v || '').trim().replace(/\s+/g, ' ');
    const aria = clean(el.getAttribute('aria-label'));
    const isSelect = el.tagName === 'SELECT';
    const own = isSelect ? '' : clean(el.innerText);
    const options = isSelect ? [...el.options].map((o) => `"${clean(o.text)}"=${o.value}`).join(', ') : undefined;
    const placeholder = clean(el.placeholder);
    const full = aria || own || clean(el.value) || placeholder || clean(el.title);
    const name = full.slice(0, 80);
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'select' ? 'combobox' : tag === 'textarea' ? 'textbox' : tag === 'input' ? (el.type === 'checkbox' ? 'checkbox' : ['button', 'submit'].includes(el.type) ? 'button' : 'textbox') : tag);
    const testId = el.getAttribute('data-testid');
    const candidates = [
      el.id && `#${CSS.escape(el.id)}`,
      testId && `[data-testid="${q(testId)}"]`,
      aria && `[aria-label="${q(aria)}"]`,
      aria && `${tag}[aria-label="${q(aria)}"]`,
      own && `text="${q(own)}"`,
      !el.value && placeholder && `[placeholder="${q(placeholder)}"]`,
    ].filter(Boolean);
    if (!candidates.length) continue;
    el.setAttribute(mark, String(out.length));
    out.push(options === undefined ? { candidates, role, name } : { candidates, role, name, options });
    if (out.length >= max) break;
  }
  return out;
}

// The render acts on the first visible match of a selector, so a selector is good when that is this element
// (or a child of it, such as the <span> holding a link's text).
// Visible duplicates (a header and a footer "About") keep the first candidate, pinned with nth.
async function pickSelector(page, i, candidates) {
  let pinned;
  for (const c of candidates) {
    const marks = await page.locator(c).filter({ visible: true }).evaluateAll((els, m) => els.map((e) => e.closest(`[${m}]`)?.getAttribute(m) ?? null), MARK).catch(() => []);
    if (marks.length === 1 && marks[0] === String(i)) return c;
    const k = marks.indexOf(String(i));
    if (k >= 0 && !pinned) pinned = `${c} >> visible=true >> nth=${k}`;
  }
  return pinned;
}

async function runAction(page, a, i) {
  const opts = { timeout: ACTION_TIMEOUT_MS };
  try {
    if (a.do === 'click') await page.click(a.target, opts);
    else if (a.do === 'move') await page.hover(a.target, opts);
    else if (a.do === 'type') await page.fill(a.target, a.text, opts);
    else if (a.do === 'select') await page.selectOption(a.target, a.value, opts);
    else await page.waitForTimeout(a.ms);
  } catch (e) {
    throw new Error(`Step ${i + 1}: couldn't ${a.do} "${a.target ?? ''}" (${String(e.message).split('\n')[0]})`);
  }
}

export async function inspectPrototype(proto, before, channel) {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch(channel ? { channel } : {});
  try {
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
    await page.goto(await servePrototype(page, proto));
    for (const [i, a] of before.entries()) await runAction(page, a, i);
    const elements = [];
    for (const [i, { candidates, ...e }] of (await page.evaluate(listElements, [MAX_ELEMENTS, MARK])).entries()) {
      const selector = await pickSelector(page, i, candidates);
      if (selector) elements.push({ selector, ...e });
    }
    return { elements, png: await page.screenshot() };
  } finally {
    await browser.close();
  }
}
