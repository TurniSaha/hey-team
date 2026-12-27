import { resolveVoice } from './voice.mjs';
import { resolveKey, resolvePaths, resolveSpeed } from './settings.mjs';

// A missing or unreadable voice record just means the generic voice, never a failure.
function voiceRow(dataDir, env) {
  try {
    const { label } = resolveVoice(dataDir, env);
    return label.startsWith('generic') ? `${label} (no clone yet - say "clone my voice")` : label;
  } catch {
    return 'generic (no clone yet - say "clone my voice")';
  }
}

// Runs every check independently so one failure never hides the others. Never includes the key value.
export async function buildSetupReport(env, platform, arch, { pickBrowser, ensureFfmpeg, ensureNode }) {
  const { dataDir, outputDir } = resolvePaths(env, platform);
  const check = async (label, fn) => {
    try {
      return { label, ok: true, value: await fn() };
    } catch (e) {
      return { label, ok: false, value: e instanceof Error ? e.message : String(e) };
    }
  };
  const items = [
    { label: 'Voice', ok: true, value: voiceRow(dataDir, env) },
    await check('Speed', () => resolveSpeed(env)),
    { label: 'Output folder', ok: true, value: outputDir },
    await check('ElevenLabs key', () => (env.WALKTHROUGH_SILENT === '1' || resolveKey(env), 'set')).then((r) => (r.ok ? r : { ...r, value: 'missing' })),
    await check('Browser', pickBrowser),
    await check('ffmpeg', async () => (await ensureFfmpeg(dataDir, platform, arch), 'ready')),
    await check('Node.js', async () => (await ensureNode(dataDir, platform, arch), 'ready')),
  ];
  return {
    ok: items.every((i) => i.ok),
    text: items.map((i) => `${i.label}: ${i.ok ? '' : 'PROBLEM - '}${i.value}`).join('\n'),
  };
}
