import { homedir } from 'node:os';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { findFiles, findPrototypes, searchHomes, savePrototype, resolvePrototype, servePrototype, inspectPrototype } from '../server/prototype.mjs';

const fixture = path.resolve(import.meta.dirname, 'fixtures/projects/index.html');
const tmp = () => mkdtempSync(path.join(tmpdir(), 'proto-'));

describe('findPrototypes', () => {
  it('finds "projects" in Downloads newest-first and ignores node_modules', () => {
    const home = tmp();
    const put = (rel, mtime) => {
      const p = path.join(home, rel);
      mkdirSync(path.dirname(p), { recursive: true });
      writeFileSync(p, '<html></html>');
      utimesSync(p, mtime, mtime);
    };
    put('Downloads/Projects old.html', 1000);
    put('Downloads/sub/PROJECTS new.html', 3000);
    put('Desktop/projects-mid.html', 2000);
    put('Downloads/node_modules/projects.html', 4000);
    put('Downloads/.hidden/projects.html', 4000);
    put('Downloads/a/b/projects-deep.html', 4000);
    put('Downloads/other.html', 5000);
    put('Downloads/projects.txt', 5000);
    const r = findPrototypes('projects', home);
    expect(r.map((x) => path.basename(x.path))).toEqual(['PROJECTS new.html', 'projects-mid.html', 'Projects old.html']);
    expect(findPrototypes('', home)[0].path).toMatch(/other\.html$/);
  });
});

describe('searchHomes', () => {
  const windowsUsers = () => {
    const users = tmp();
    for (const d of ['Sam Lee', 'Public', 'Default', 'dev']) mkdirSync(path.join(users, d));
    writeFileSync(path.join(users, 'desktop.ini'), '');
    return users;
  };
  it('is just the home folder outside WSL, even when a Windows-looking folder exists', () => {
    const usersDir = windowsUsers();
    expect(searchHomes('/Users/x', { release: '27.0.0', usersDir })).toEqual(['/Users/x']);
    expect(searchHomes('/home/x', { release: '6.8.0-64-generic', usersDir })).toEqual(['/home/x']);
  });
  it('inside WSL 1 and WSL 2 adds the real Windows profile projects, not Public or Default, not files', () => {
    const usersDir = windowsUsers();
    const want = ['/home/dev', path.posix.join(usersDir, 'Sam Lee'), path.posix.join(usersDir, 'dev')];
    expect(searchHomes('/home/dev', { release: '5.15.167.4-microsoft-standard-WSL2', usersDir }).sort()).toEqual(want.sort());
    expect(searchHomes('/home/dev', { release: '4.4.0-19041-Microsoft', usersDir }).sort()).toEqual(want.sort());
  });
  it('inside WSL with no Windows drive mounted falls back to the home folder', () => {
    expect(searchHomes('/home/x', { release: '5.15.0-microsoft-standard-WSL2', usersDir: path.join(tmp(), 'missing') })).toEqual(['/home/x']);
  });
  it('findFiles searches every home it is given: a Windows Downloads file is found from WSL', () => {
    const linuxHome = tmp();
    const usersDir = windowsUsers();
    mkdirSync(path.join(usersDir, 'Sam Lee', 'Downloads'));
    writeFileSync(path.join(usersDir, 'Sam Lee', 'Downloads', 'Projects v2.html'), '<html></html>');
    mkdirSync(path.join(linuxHome, 'Documents'));
    writeFileSync(path.join(linuxHome, 'Documents', 'projects-linux.html'), '<html></html>');
    const homes = searchHomes(linuxHome, { release: '5.15.0-microsoft-standard-WSL2', usersDir });
    expect(findPrototypes('projects', homes).map((x) => path.basename(x.path)).sort()).toEqual(['Projects v2.html', 'projects-linux.html']);
  });
});

describe('findFiles', () => {
  it('finds recordings by extension and ignores html', () => {
    const home = tmp();
    for (const rel of ['Downloads/Voice memo.m4a', 'Downloads/old walkthrough.mov', 'Downloads/page.html']) {
      mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
      writeFileSync(path.join(home, rel), 'x');
    }
    const r = findFiles('', home, ['.m4a', '.mov']);
    expect(r.map((x) => path.basename(x.path)).sort()).toEqual(['Voice memo.m4a', 'old walkthrough.mov']);
  });
});

describe('savePrototype', () => {
  it('rejects names with / \\ or ..', () => {
    const d = tmp();
    for (const n of ['a/b', 'a\\b', '..', 'x..y']) expect(() => savePrototype(d, n, 'x')).toThrow();
    const p = savePrototype(d, 'mine', '<p>hi</p>');
    expect(p).toBe(path.join(d, 'prototypes', 'mine.html'));
    expect(readFileSync(p, 'utf8')).toBe('<p>hi</p>');
  });
});

describe('resolvePrototype', () => {
  it('resolves paths with spaces/accents and path.win32 backslash paths', () => {
    const yes = () => true;
    expect(resolvePrototype({ path: '/Users/Zoë Müller/Downloads/Projects v2.html' }, yes)).toEqual({ root: '/Users/Zoë Müller/Downloads', entry: 'Projects v2.html' });
    expect(resolvePrototype({ path: 'C:\\Users\\Sam Lee\\Downloads\\Projects v2.html' }, yes)).toEqual({ root: 'C:\\Users\\Sam Lee\\Downloads', entry: 'Projects v2.html' });
    expect(resolvePrototype({ url: 'https://example.com/x' })).toEqual({ url: 'https://example.com/x' });
  });
  it('expands a leading ~/ to the home folder', () => {
    expect(resolvePrototype({ path: '~/Downloads/f.html' }, () => true)).toEqual({ root: path.join(homedir(), 'Downloads'), entry: 'f.html' });
  });
  it('rejects a path that is relative or does not exist, before any voice credits are spent', () => {
    expect(() => resolvePrototype({ path: '/no/such/dir/x.html' })).toThrow("Couldn't find the prototype file at /no/such/dir/x.html");
    expect(() => resolvePrototype({ path: 'projects.html' })).toThrow("Couldn't find the prototype file at projects.html");
    expect(resolvePrototype({ path: fixture })).toEqual({ root: path.dirname(fixture), entry: 'index.html' });
  });
  it('rejects file:// and javascript: urls', () => {
    expect(() => resolvePrototype({ url: 'file:///etc/passwd' })).toThrow();
    expect(() => resolvePrototype({ url: 'javascript:alert(1)' })).toThrow();
    expect(() => resolvePrototype({})).toThrow();
  });
});

describe('browser', () => {
  let browser;
  beforeAll(async () => { browser = await chromium.launch(); });
  afterAll(async () => { await browser?.close(); });

  it('serves sibling assets and 404s ../ and %2e%2e escapes', async () => {
    const root = tmp();
    mkdirSync(path.join(root, 'site'));
    writeFileSync(path.join(root, 'site', 'my page.html'), '<p>ok</p>');
    writeFileSync(path.join(root, 'site', 'a.css'), 'body{}');
    writeFileSync(path.join(root, 'secret.txt'), 'secret');
    const page = await browser.newPage();
    const url = await servePrototype(page, { root: path.join(root, 'site'), entry: 'my page.html' });
    expect(url).toBe('http://prototype.test/my%20page.html');
    await page.goto(url);
    const get = (p) => page.evaluate(async (u) => { const r = await fetch(u); return [r.status, r.headers.get('content-type'), await r.text()]; }, p);
    expect(await get('/a.css')).toEqual([200, 'text/css; charset=utf-8', 'body{}']);
    for (const p of ['/..%2fsecret.txt', '/%2e%2e/secret.txt', '/..%5csecret.txt', '/../secret.txt']) {
      const [status, , body] = await get(p);
      expect(status, p).toBe(404);
      expect(body).not.toContain('secret');
    }
    await page.close();
  });

  it('inspect lists #new-project', async () => {
    const proto = resolvePrototype({ path: fixture });
    const { elements, png } = await inspectPrototype(proto, [], undefined);
    expect(elements.map((e) => e.selector)).toContain('#new-project');
    expect(png.subarray(1, 4).toString()).toBe('PNG');
  }, 30000);

  it('inspect with before=[click #new-project] lists #name, #colour, #save', async () => {
    const proto = resolvePrototype({ path: fixture });
    const { elements } = await inspectPrototype(proto, [{ do: 'click', target: '#new-project' }], undefined);
    const sel = elements.map((e) => e.selector);
    expect(sel).toEqual(expect.arrayContaining(['#name', '#colour', '#save']));
  }, 30000);

  it('every listed selector picks out exactly one visible element; visible duplicates get an nth', async () => {
    const root = tmp();
    writeFileSync(path.join(root, 'd.html'), '<input placeholder="Find me"><button>Save</button><button>Save</button><button aria-label="Close it">x</button><button>Go</button>');
    const dup = await inspectPrototype({ root, entry: 'd.html' }, [], undefined);
    expect(dup.elements.map((e) => e.selector).sort()).toEqual([
      '[aria-label="Close it"]', '[placeholder="Find me"]', 'text="Go"',
      'text="Save" >> visible=true >> nth=0', 'text="Save" >> visible=true >> nth=1',
    ]);
    const { elements } = await inspectPrototype(resolvePrototype({ path: fixture }), [], undefined);
    const search = elements.find((e) => e.name === 'Search projects...');
    expect(search.selector).toMatch(/^\[placeholder=/);
    const browser2 = await chromium.launch();
    const page = await browser2.newPage();
    await page.goto(await servePrototype(page, resolvePrototype({ path: fixture })));
    for (const e of elements) expect(await page.locator(e.selector).filter({ visible: true }).count(), e.selector).toBe(1);
    await browser2.close();
  }, 60000);

  it('a website with a hidden phone menu and a footer copy still lists its header menu', async () => {
    const root = tmp();
    writeFileSync(path.join(root, 'site.html'), `
      <nav class="mobile" style="display:none"><a href="#s">Software</a><a href="#a">About</a><a href="#d">Book Demo</a></nav>
      <header><a href="#s" data-k="nav-software"><span>Software</span><i></i></a><a href="#a" data-k="nav-about">About</a>
        <input aria-label="Search" placeholder="Search..." data-k="search-box"><button aria-label="Search" data-k="search-go">o</button>
        <a href="#d" data-k="book">Book Demo</a></header>
      <footer><a href="#a" data-k="footer-about">About</a></footer>`);
    const { elements } = await inspectPrototype({ root, entry: 'site.html' }, [], undefined);
    const browser2 = await chromium.launch();
    const page = await browser2.newPage();
    await page.goto(await servePrototype(page, { root, entry: 'site.html' }));
    // What the render clicks: the first visible match of each selector.
    const keys = [];
    for (const e of elements) keys.push(await page.locator(e.selector).filter({ visible: true }).first().evaluate((el) => el.closest('[data-k]').dataset.k));
    await browser2.close();
    expect(keys.sort()).toEqual(['book', 'footer-about', 'nav-about', 'nav-software', 'search-box', 'search-go']);
    expect(elements.map((e) => e.selector)).toEqual(expect.arrayContaining(['text="Software"', 'input[aria-label="Search"]', 'button[aria-label="Search"]']));
  }, 60000);

  it('names with backslashes and quotes do not break inspect', async () => {
    const root = tmp();
    writeFileSync(path.join(root, 'q.html'), '<button aria-label=\'C:\\ "x"\'>i</button><input placeholder=\'a\\\'><button>Ok</button>');
    const { elements, png } = await inspectPrototype({ root, entry: 'q.html' }, [], undefined);
    expect(png.length).toBeGreaterThan(0);
    expect(elements.map((e) => e.selector)).toContain('text="Ok"');
    const browser2 = await chromium.launch();
    const page = await browser2.newPage();
    await page.goto(await servePrototype(page, { root, entry: 'q.html' }));
    for (const e of elements) expect(await page.locator(e.selector).filter({ visible: true }).count(), e.selector).toBe(1);
    expect(elements.length).toBe(3);
    await browser2.close();
  }, 60000);

  it('a before action on a missing selector fails within 10 s naming the selector', async () => {
    const proto = resolvePrototype({ path: fixture });
    const t = Date.now();
    await expect(inspectPrototype(proto, [{ do: 'click', target: '#nope' }], undefined)).rejects.toThrow(/Step 1.*#nope/);
    expect(Date.now() - t).toBeLessThan(10000);
  }, 30000);

  describe('page without <meta charset> and a select', () => {
    const quirks = resolvePrototype({ path: path.resolve(import.meta.dirname, 'fixtures/quirks/index.html') });

    it('serves html as utf-8 so Café — 📍 “Save” is not mojibake', async () => {
      const { elements } = await inspectPrototype(quirks, [], undefined);
      expect(elements.find((e) => e.selector === '#cafe').name).toBe('Café — 📍 “Save”');
    }, 30000);

    it('lists each option of a select with its value and label', async () => {
      const { elements } = await inspectPrototype(quirks, [], undefined);
      const sel = elements.find((e) => e.selector === '#colour');
      expect(sel.options).toBe('"Navy"=#132E61, "Green"=#1E7A46');
    }, 30000);
  });
});
