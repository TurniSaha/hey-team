import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { validateDemo } from '@argo-video/cli';
import { parseScript, generateDemo } from '../server/script.mjs';

const step = (over = {}) => ({ say: 'Click the button.', actions: [{ do: 'click', target: '#go' }], ...over });
const script = (over = {}) => ({ slug: 'new-project', prototype: { path: '/tmp/a.html' }, steps: [step()], ...over });
const MODULE_URL = 'file:///ext/server/prototype.mjs';

describe('parseScript', () => {
  it('accepts a valid script', () => {
    expect(parseScript(script()).slug).toBe('new-project');
  });
  it.each(['New Project', '-x', '', 'a'.repeat(62), 'a/b'])('rejects slug %j', (slug) => {
    expect(() => parseScript(script({ slug }))).toThrow(/slug/);
  });
  it.each(['mine', 'generic'])('accepts voice %s', (voice) => {
    expect(parseScript(script({ voice })).voice).toBe(voice);
  });
  it('accepts a script with no voice', () => {
    expect(parseScript(script()).voice).toBeUndefined();
  });
  it('rejects any other voice', () => {
    expect(() => parseScript(script({ voice: 'someone-else' }))).toThrow(/voice/);
  });
  it('requires at least one step, with no upper limit', () => {
    expect(() => parseScript(script({ steps: [] }))).toThrow(/steps/);
    expect(parseScript(script({ steps: Array(500).fill(step()) })).steps).toHaveLength(500);
  });
  it('limits say to 60 words', () => {
    expect(() => parseScript(script({ steps: [step({ say: Array(61).fill('w').join(' ') })] }))).toThrow(/say/);
    parseScript(script({ steps: [step({ say: Array(60).fill('w').join(' ') })] }));
  });
  it('validates actions', () => {
    const bad = (a) => () => parseScript(script({ steps: [step({ actions: [a] })] }));
    expect(bad({ do: 'type', target: '#a' })).toThrow(/type needs text/);
    expect(bad({ do: 'select', target: '#a' })).toThrow(/select needs value/);
    expect(bad({ do: 'wait', ms: 5001 })).toThrow(/5000/);
  });
  it('needs exactly one of path/url', () => {
    expect(() => parseScript(script({ prototype: {} }))).toThrow(/prototype/);
    expect(() => parseScript(script({ prototype: { path: '/a.html', url: 'http://x' } }))).toThrow(/prototype/);
    parseScript(script({ prototype: { url: 'http://x' } }));
  });
});

describe('generateDemo', () => {
  const two = parseScript(script({
    steps: [
      step({ say: 'First, hover.', actions: [{ do: 'move', target: '#a' }, { do: 'wait', ms: 500 }] }),
      step({ say: 'Then fill it in.', actions: [{ do: 'type', target: '#n', text: 'Hi' }, { do: 'select', target: '#c', value: 'red' }, { do: 'click', target: '#go' }] }),
    ],
  }));
  const proto = { root: '/tmp', entry: 'a.html' };

  it('marks s1..sN in order, each followed by its actions and a hold', () => {
    const { demoTs, scenes } = generateDemo(two, proto, MODULE_URL);
    const i = (s) => demoTs.indexOf(s);
    expect(i("narration.mark('s1')")).toBeGreaterThan(-1);
    expect(i("narration.mark('s1')")).toBeLessThan(i('"#a"'));
    expect(i('"#a"')).toBeLessThan(i("hold('s1')"));
    expect(i("hold('s1')")).toBeLessThan(i("narration.mark('s2')"));
    expect(i("narration.mark('s2')")).toBeLessThan(i('"#n"'));
    expect(i('"#go"')).toBeLessThan(i("hold('s2')"));
    expect(scenes).toEqual([{ scene: 's1', text: 'First, hover.' }, { scene: 's2', text: 'Then fill it in.' }]);
  });
  it('waits for the page and holds after the last step, so the last click shows its result', () => {
    const { demoTs } = generateDemo(two, proto, MODULE_URL);
    const end = demoTs.slice(demoTs.lastIndexOf("hold('s2')"));
    expect(end).toMatch(/waitForLoadState\('load', \{ timeout: 5000 \}\)[\s\S]*waitForTimeout\(1200\);\s+await repaint\(\)/);
  });
  it('keeps hostile target and text only in JSON.stringify form; narration absent from ts', () => {
    const target = `"]);process.exit(1);//'\`\${x}`;
    const text = `'; throw new Error("pwn"); '`;
    const s = parseScript(script({ steps: [step({ say: 'Secret narration words.', actions: [{ do: 'type', target, text }] })] }));
    const { demoTs } = generateDemo(s, proto, MODULE_URL);
    expect(demoTs).toContain(JSON.stringify(target));
    expect(demoTs).toContain(JSON.stringify(text));
    expect(demoTs.split(JSON.stringify(target)).join('').includes('process.exit')).toBe(false);
    expect(demoTs.split(JSON.stringify(text)).join('').includes('pwn')).toBe(false);
    expect(demoTs).not.toContain('Secret narration');
  });
  it('timeoutMs = 30000 + 12000 x steps + 600 x words of narration, and is emitted', () => {
    const { demoTs, timeoutMs } = generateDemo(two, proto, MODULE_URL);
    expect(timeoutMs).toBe(30000 + 12000 * 2 + 600 * 6); // 'First, hover.' + 'Then fill it in.' = 6 words
    expect(demoTs).toContain('test.setTimeout(57600)');
  });
  it('imports servePrototype from the module url and embeds the proto', () => {
    const { demoTs } = generateDemo(two, proto, MODULE_URL);
    expect(demoTs).toContain(JSON.stringify(MODULE_URL));
    expect(demoTs).toContain(JSON.stringify(proto));
    expect(demoTs).toContain("seed: \"new-project\"");
  });
  it("passes Argo's validateDemo", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'demos-'));
    const { demoTs, scenes } = generateDemo(two, proto, MODULE_URL);
    writeFileSync(path.join(dir, 'new-project.demo.ts'), demoTs);
    writeFileSync(path.join(dir, 'new-project.scenes.json'), JSON.stringify(scenes, null, 2));
    const r = await validateDemo({ demoName: 'new-project', demosDir: dir });
    expect(r.errors).toEqual([]);
  });
});

describe('generated act helper', () => {
  const proto = { root: '/tmp', entry: 'a.html' };
  const demo = generateDemo(parseScript(script({ steps: [step({ say: 'Go.', actions: [{ do: 'click', target: '#save' }] })] })), proto, MODULE_URL).demoTs;

  it('sets page-wide action timeout 8000 and a generous navigation timeout', () => {
    expect(demo).toContain('page.setDefaultTimeout(8000)');
    expect(demo).toContain('page.setDefaultNavigationTimeout(30000)');
  });

  it('says "couldn\'t find" only when never visible, and names the failed action otherwise, within 30 s', async () => {
    const src = /const act = ([\s\S]*?\n  \};)\n/.exec(demo)[1];
    const { chromium } = await import('playwright');
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.goto('data:text/html,<button id="save" disabled>Save</button>');
      page.setDefaultTimeout(8000);
      const act = new Function('page', `return ${src.replace(/: number|: string|: any| as Error/g, '')}`)(page);
      const t = Date.now();
      await expect(act(2, '#nope', 'click', (l) => l.click())).rejects.toThrow('Step 2: couldn\'t find "#nope"');
      await expect(act(3, '#save', 'click', (l) => l.click())).rejects.toThrow(/^Step 3: couldn't click "#save" \(.+\)$/);
      expect(Date.now() - t).toBeLessThan(30000);
      // A target that matches several elements acts on the first visible one instead of failing Playwright's strict mode.
      await page.goto('data:text/html,<div hidden>Overview</div><h3>Overview</h3><button>Product Overview Slides</button>');
      await expect(act(4, 'text=Overview', 'move to', (l) => l.hover())).resolves.toBeUndefined();
    } finally {
      await browser.close();
    }
  }, 60000);
});
