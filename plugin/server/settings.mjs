import { homedir } from 'node:os';
import path from 'node:path';

const DEFAULT_SPEED = 1.35;
const APP_NAME = 'Walkthrough Videos';

export function resolveKey(env) {
  const apiKey = (env.ELEVENLABS_API_KEY ?? '').trim();
  if (!apiKey) throw new Error('The ElevenLabs API key is missing. Run /plugin configure walkthrough-videos@walkthrough-videos in Claude Code and paste it in.');
  return apiKey;
}

export function resolveSpeed(env) {
  const speed = env.WALKTHROUGH_SPEED ? Number(env.WALKTHROUGH_SPEED) : DEFAULT_SPEED;
  if (!Number.isFinite(speed) || speed <= 0) throw new Error(`Speed must be a positive number, got "${env.WALKTHROUGH_SPEED}".`);
  return speed;
}

export function resolvePaths(env, platform) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const home = env.HOME || env.USERPROFILE || homedir();
  // Not %APPDATA% on Windows: Store-installed Claude redirects new AppData folders into its package,
  // and the detached render child (outside the package) would then not see the job files.
  const dataDir = platform === 'darwin'
    ? p.join(home, 'Library', 'Application Support', APP_NAME)
    : p.join(home, '.walkthrough-videos');
  // Some hosts pass a literal ${HOME} through unexpanded.
  const configured = env.WALKTHROUGH_OUTPUT_DIR?.replace('${HOME}', home);
  const outputDir = configured ? p.normalize(configured) : p.join(home, 'Documents', 'Walkthrough Videos');
  return { dataDir, outputDir };
}

// Reads the plugin's env into Settings. Throws Errors whose messages are shown to the user.
export function readSettings(env, platform) {
  const silent = env.WALKTHROUGH_SILENT === '1'; // CI-only hook: no narration, so no ElevenLabs key
  const apiKey = silent ? '' : resolveKey(env);
  return { apiKey, silent, speed: resolveSpeed(env), ...resolvePaths(env, platform) };
}
