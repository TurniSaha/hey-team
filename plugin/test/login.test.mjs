import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loginFile, withLogin, forgetLogin, openLoginWindow, isLoginOpen } from '../server/login.mjs';
import { inspectPrototype } from '../server/prototype.mjs';

const tmp = () => mkdtempSync(path.join(tmpdir(), 'login-'));

// A site that shows its dashboard only to a visitor holding the session cookie it sets at /login.
const PAGES = {
  '/login': () => '<p>Welcome back</p>',
  '/': (signedIn) => (signedIn ? '<button id="dashboard">Dashboard</button>' : '<input id="username"><input id="password" type="password">'),
  '/ls': () => '<button id="ls"></button><script>document.getElementById("ls").textContent = localStorage.getItem("k") || "none"</script>',
};

describe('saved logins', () => {
  let server;
  let base;
  beforeAll(async () => {
    server = createServer((req, res) => {
      const signedIn = /(?:^|;\s*)sid=abc(?:;|$)/.test(req.headers.cookie ?? '');
      const page = PAGES[new URL(req.url, 'http://x').pathname];
      if (!page) return res.writeHead(404).end();
      const headers = { 'content-type': 'text/html' };
      if (req.url === '/login') headers['set-cookie'] = 'sid=abc; HttpOnly; Path=/';
      res.writeHead(200, headers).end(page(signedIn));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(() => server?.close());

  it('keys a login by site, so every page of a site shares it', () => {
    const dir = tmp();
    expect(loginFile(dir, 'https://app.example.com/a')).toBe(loginFile(dir, 'https://app.example.com/b?x=1'));
    expect(loginFile(dir, 'https://app.example.com/')).not.toBe(loginFile(dir, 'https://www.example.org/'));
    expect(loginFile(dir, 'http://127.0.0.1:3000/')).toBe(path.join(dir, 'logins', '127.0.0.1_3000.json'));
    expect(() => loginFile(dir, 'file:///etc/passwd')).toThrow(/http/);
  });

  it('a page opened without a saved login shows the login form', async () => {
    const { elements } = await inspectPrototype(withLogin({ url: `${base}/` }, tmp()), [], undefined);
    expect(elements.map((e) => e.selector)).toContain('#username');
  }, 30000);

  it('saves the login when the person closes the window, and later pages open signed in', async () => {
    const dir = tmp();
    const file = loginFile(dir, `${base}/`);
    const w = await openLoginWindow(`${base}/`, file, undefined, { headless: true });
    expect(isLoginOpen(file)).toBe(true);
    await w.page.goto(`${base}/login`); // stands in for the person typing their password
    await w.page.evaluate(() => localStorage.setItem('k', 'v'));
    await w.page.close();
    await w.done;
    expect(isLoginOpen(file)).toBe(false);
    expect(statSync(file).mode & 0o777).toBe(process.platform === 'win32' ? statSync(file).mode & 0o777 : 0o600);
    expect(JSON.parse(readFileSync(file, 'utf8')).cookies.map((c) => c.name)).toContain('sid');

    const signedIn = await inspectPrototype(withLogin({ url: `${base}/` }, dir), [], undefined);
    expect(signedIn.elements.map((e) => e.selector)).toEqual(['#dashboard']);
    const ls = await inspectPrototype(withLogin({ url: `${base}/ls` }, dir), [], undefined);
    expect(ls.elements[0].name).toBe('v');

    expect(forgetLogin(dir, `${base}/`)).toBe(true);
    expect(existsSync(file)).toBe(false);
    expect(withLogin({ url: `${base}/` }, dir)).toEqual({ url: `${base}/` });
    expect(forgetLogin(dir, `${base}/`)).toBe(false);
  }, 60000);

  it('finds a login saved under the address the person started at when the site moved them elsewhere', () => {
    // Logging in at www.example.com ends on www.example.net, so the cookies belong to example.net.
    const dir = tmp();
    const file = loginFile(dir, 'https://www.example.com/');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ cookies: [{ name: 'CFID', domain: 'www.example.net' }, { name: '_ga', domain: '.example.net' }], origins: [] }));
    expect(withLogin({ url: 'https://www.example.net/index.cfm?x=1' }, dir).login).toBe(file);
    expect(withLogin({ url: 'https://reports.example.net/' }, dir).login).toBe(file);
    expect(withLogin({ url: 'https://notexample.net/' }, dir).login).toBeUndefined();
    expect(withLogin({ url: 'https://example.org/' }, dir).login).toBeUndefined();
    expect(forgetLogin(dir, 'https://www.example.net/')).toBe(true);
    expect(existsSync(file)).toBe(false);
  });

  it('leaves file prototypes alone', () => {
    expect(withLogin({ root: '/x', entry: 'a.html' }, tmp())).toEqual({ root: '/x', entry: 'a.html' });
  });
});
