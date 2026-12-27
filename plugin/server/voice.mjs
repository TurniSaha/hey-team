import fs from 'node:fs';
import path from 'node:path';

// "Maisie", an ElevenLabs voice-library voice. The older default voices are being retired from 2026-12-31.
export const GENERIC_VOICE_ID = 'QtY3JBOUKEB5xzrRfOKc';

const FILE = 'my-voice.json';
const filePath = (dataDir) => path.join(dataDir, FILE);

// A missing, unparseable or voiceId-less file all mean "no personal voice".
export function readMyVoice(dataDir) {
  try {
    const rec = JSON.parse(fs.readFileSync(filePath(dataDir), 'utf8'));
    return rec && typeof rec.voiceId === 'string' && rec.voiceId ? rec : undefined;
  } catch {
    return undefined;
  }
}

// Atomic: several Claude Code sessions may share this file.
export function writeMyVoice(dataDir, record) {
  fs.mkdirSync(dataDir, { recursive: true });
  const target = filePath(dataDir);
  const part = `${target}.part`;
  fs.writeFileSync(part, JSON.stringify(record, null, 2));
  fs.renameSync(part, target);
}

export function clearMyVoice(dataDir) {
  fs.rmSync(filePath(dataDir), { force: true });
}

// choice: 'mine' | 'generic' | undefined (mine if present, else generic).
// The generic voice is the one from the plugin's voice setting, else GENERIC_VOICE_ID.
export function resolveVoice(dataDir, env, choice) {
  const mine = choice === 'generic' ? undefined : readMyVoice(dataDir);
  if (mine) return { voiceId: mine.voiceId, label: `your voice (${mine.name})` };
  if (choice === 'mine') throw new Error('You have no cloned voice yet. Call clone_voice with a short voice recording first, or ask for the generic voice.');
  const chosen = (env.WALKTHROUGH_VOICE_ID ?? '').trim();
  return chosen ? { voiceId: chosen, label: `generic (voice ID ${chosen} from the settings)` } : { voiceId: GENERIC_VOICE_ID, label: 'generic' };
}
