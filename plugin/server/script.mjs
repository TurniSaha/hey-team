import { z } from 'zod';

export const ActionSchema = z
  .object({
    do: z.enum(['move', 'click', 'type', 'select', 'wait']),
    target: z.string().optional(),
    text: z.string().optional(),
    value: z.string().optional(),
    ms: z.number().optional(),
  })
  .superRefine((a, ctx) => {
    const need = (ok, message) => ok || ctx.addIssue({ code: 'custom', message });
    if (a.do !== 'wait') need(a.target, `${a.do} needs a target`);
    if (a.do === 'type') need(a.text !== undefined, 'type needs text');
    if (a.do === 'select') need(a.value !== undefined, 'select needs value');
    if (a.do === 'wait') need(a.ms !== undefined && a.ms <= 5000, 'wait needs ms of at most 5000');
  });

export const ScriptSchema = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}$/, 'use lowercase letters, digits and dashes (max 61 characters)'),
  prototype: z
    .object({ path: z.string().min(1).optional(), url: z.string().min(1).optional() })
    .refine((p) => Boolean(p.path) !== Boolean(p.url), 'give exactly one of path or url'),
  steps: z
    .array(
      z.object({
        say: z.string().refine((s) => s.trim().split(/\s+/).length <= 60, 'at most 60 words'),
        actions: z.array(ActionSchema),
      }),
    )
    .min(1),
  voice: z.enum(['mine', 'generic']).optional(),
});

export function parseScript(input) {
  const r = ScriptSchema.safeParse(input);
  if (r.success) return r.data;
  const issues = r.error.issues.map((i) => `${i.path.join('.') || 'script'}: ${i.message}`);
  throw new Error(`Invalid script:\n${issues.join('\n')}`);
}

const J = JSON.stringify;
const ACTION_TIMEOUT_MS = 8000;
const END_HOLD_MS = 1200;

const VERBS = { move: 'move to', click: 'click', type: 'type into', select: 'select in' };

function actionCode(a, n) {
  if (a.do === 'wait') return `  await page.waitForTimeout(${a.ms});`;
  const body = {
    move: `await cursor.moveTo(l);`,
    click: `await cursor.click(l);`,
    type: `await cursor.click(l); await demoType(page, ${J(a.target)}, ${J(a.text)}, 45);`,
    select: `await cursor.moveTo(l); await page.selectOption(${J(a.target)}, ${J(a.value)}, { timeout: ${ACTION_TIMEOUT_MS} });`,
  }[a.do];
  return `  await act(${n}, ${J(a.target)}, ${J(VERBS[a.do])}, async (l) => { ${body} });`;
}

export function generateDemo(script, proto, prototypeModuleUrl) {
  // Each step's narration is held on screen, so allow for it: ~600 ms per word covers a 60-word line.
  const words = script.steps.reduce((n, s) => n + s.say.trim().split(/\s+/).filter(Boolean).length, 0);
  const timeoutMs = 30000 + 12000 * script.steps.length + 600 * words;
  const steps = script.steps.map((s, i) => {
    const id = `s${i + 1}`;
    return [`  narration.mark('${id}');`, ...s.actions.map((a) => actionCode(a, i + 1)), `  await hold('${id}');`].join('\n');
  });
  const demoTs = `import { test, createHumanCursor, demoType } from '@argo-video/cli';
import { servePrototype } from ${J(prototypeModuleUrl)};

test(${J(script.slug)}, async ({ page, narration }) => {
  test.setTimeout(${timeoutMs});
  page.setDefaultTimeout(${ACTION_TIMEOUT_MS});
  page.setDefaultNavigationTimeout(30000);

  await page.goto(await servePrototype(page, ${J(proto)}));
  await narration.startRecording(page);

  const cursor = await createHumanCursor(page, { seed: ${J(script.slug)}, size: 30 });
  const hold = (scene: string) => page.waitForTimeout(narration.durationFor(scene));
  // Chrome sends a frame only when something is drawn, and the video ends at the last frame it sent.
  // Draws one nearly transparent pixel in the corner.
  const repaint = () => page.evaluate(() => {
    const dot = document.createElement('div');
    dot.style.cssText = 'position:fixed;right:0;bottom:0;width:1px;height:1px;pointer-events:none;z-index:2147483647;background:rgba(128,128,128,.02)';
    document.documentElement.append(dot);
  }).catch(() => {});
  const act = async (n: number, target: string, verb: string, run: any) => {
    const l = page.locator(target).filter({ visible: true }).first(); // a loose target can match several elements, some hidden
    try {
      await l.waitFor({ timeout: ${ACTION_TIMEOUT_MS} });
    } catch {
      throw new Error(\`Step \${n}: couldn't find "\${target}"\`);
    }
    try {
      await run(l);
    } catch (e) {
      throw new Error(\`Step \${n}: couldn't \${verb} "\${target}" (\${String((e as Error).message).split('\\n')[0]})\`);
    }
  };

${steps.join('\n\n')}

  // Let the last action's result load and stay on screen instead of cutting on the final word.
  await page.waitForLoadState('load', { timeout: 5000 }).catch(() => {});
  await repaint();
  await page.waitForTimeout(${END_HOLD_MS});
  await repaint();
  await page.waitForTimeout(100);
});
`;
  const scenes = script.steps.map((s, i) => ({ scene: `s${i + 1}`, text: s.say }));
  return { demoTs, scenes, timeoutMs };
}
