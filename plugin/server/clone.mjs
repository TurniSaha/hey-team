import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { redact, ttsBody } from './render.mjs';
import { readMyVoice, writeMyVoice, clearMyVoice } from './voice.mjs';

const API = 'https://api.elevenlabs.io/v1';
const MIN_SECONDS = 30;
const MAX_SECONDS = 180;
const BITRATE = 64000; // constant, so MP3 length in seconds = bytes * 8 / BITRATE

const defaultRun = (file, args) => execFileSync(file, args, { maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });

export function validateName(name) {
  const n = String(name ?? '').trim();
  if (!/^[\p{L} '.-]{1,40}$/u.test(n)) {
    throw new Error('The name must be 1 to 40 characters: letters, spaces, hyphens, apostrophes or dots.');
  }
  return n;
}

// Mono MP3, at most 180 s, from the optional start/end window (seconds). Uses execFile, never a shell.
export function extractSample(ffmpeg, file, { start, end } = {}, run = defaultRun) {
  const from = Number.isFinite(start) && start > 0 ? start : 0;
  const window = Number.isFinite(end) && end > from ? end - from : Infinity;
  const length = Math.min(MAX_SECONDS, window);
  const args = ['-v', 'error', ...(from ? ['-ss', String(from)] : []), '-i', file, '-t', String(length), '-vn', '-ac', '1', '-b:a', '64k', '-f', 'mp3', 'pipe:1'];
  let out;
  try {
    out = run(ffmpeg, args);
  } catch (e) {
    const text = `${e?.stderr ?? ''}${e?.message ?? ''}`;
    if (/does not contain any stream|no audio|Stream map/i.test(text)) throw new Error('This file has no sound');
    throw new Error(`Could not read that recording: ${text.split('\n')[0].slice(0, 200)}`);
  }
  const buf = Buffer.isBuffer(out) ? out : Buffer.from(out);
  if (buf.length === 0 || (buf.length * 8) / BITRATE < MIN_SECONDS) {
    throw new Error('The recording is too short. Record about a minute of natural speech and try again.');
  }
  return buf;
}

async function apiError(res, apiKey) {
  return new Error(redact(`ElevenLabs ${res.status}: ${(await res.text()).slice(0, 300)}`, apiKey));
}

async function checkAccount(fetchImpl, apiKey) {
  const res = await fetchImpl(`${API}/user/subscription`, { headers: { 'xi-api-key': apiKey } });
  if (!res.ok) throw await apiError(res, apiKey);
  const sub = await res.json();
  if (!sub.can_use_instant_voice_cloning) throw new Error("This ElevenLabs plan can't clone voices. Upgrade to one with instant voice cloning, or keep using the generic voice.");
  if (sub.voice_slots_used >= sub.voice_limit) throw new Error('Your ElevenLabs account has no free voice slots. Delete a voice you no longer use on elevenlabs.io, then try again.');
}

async function deleteVoice(fetchImpl, apiKey, voiceId) {
  const res = await fetchImpl(`${API}/voices/${encodeURIComponent(voiceId)}`, { method: 'DELETE', headers: { 'xi-api-key': apiKey } });
  if (!res.ok && res.status !== 404) throw await apiError(res, apiKey);
}

// One real text-to-speech request with the new voice: ElevenLabs can accept a clone and still refuse to speak with it.
async function testVoice(fetchImpl, apiKey, voiceId) {
  const res = await fetchImpl(`${API}/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`, {
    method: 'POST',
    headers: { 'xi-api-key': apiKey, 'Content-Type': 'application/json' },
    body: ttsBody('Testing my new voice.'),
  });
  if (res.ok) return;
  const body = (await res.text()).slice(0, 300);
  try {
    await deleteVoice(fetchImpl, apiKey, voiceId);
  } catch {
    // the failed voice is not saved either way
  }
  if (/voice_access_denied|requires verification/i.test(body)) {
    throw new Error('ElevenLabs wants to verify this voice before it can be used, so it was not saved. Try again with a clear recording of your own voice.');
  }
  throw new Error(`ElevenLabs could not speak with the new voice, so it was not saved: ${res.status} ${body.slice(0, 150)}`);
}

export async function cloneVoice({ apiKey, dataDir, ffmpeg, file, name, start, end, consent, fetchImpl = fetch, run }) {
  try {
    if (consent !== true) throw new Error('Only clone your own voice. Please confirm this recording is your own voice and that you agree to it being cloned.');
    const clean = validateName(name);
    if (!file || !existsSync(file)) throw new Error('I could not find that recording file.');
    await checkAccount(fetchImpl, apiKey);
    const sample = extractSample(ffmpeg, file, { start, end }, run);

    const form = new FormData();
    form.append('name', `${clean} (Walkthrough Videos)`);
    form.append('description', 'Prototype walkthrough narration, cloned with consent');
    form.append('remove_background_noise', 'true');
    form.append('files', new Blob([sample], { type: 'audio/mpeg' }), 'sample.mp3');
    const res = await fetchImpl(`${API}/voices/add`, { method: 'POST', headers: { 'xi-api-key': apiKey }, body: form });
    if (!res.ok) throw await apiError(res, apiKey);
    const { voice_id: voiceId } = await res.json();
    if (!voiceId) throw new Error('ElevenLabs did not return a voice ID.');

    await testVoice(fetchImpl, apiKey, voiceId);

    const previous = readMyVoice(dataDir);
    writeMyVoice(dataDir, { voiceId, name: clean, createdAt: Date.now() });
    if (previous) {
      try {
        await deleteVoice(fetchImpl, apiKey, previous.voiceId);
      } catch {
        // the new voice is already saved; a leftover old one is harmless
      }
    }
    return { voiceId, name: clean, replaced: Boolean(previous) };
  } catch (e) {
    throw new Error(redact(e?.message ?? e, apiKey));
  }
}

export async function removeVoice({ apiKey, dataDir, fetchImpl = fetch }) {
  const rec = readMyVoice(dataDir);
  if (!rec) return { removed: false };
  try {
    await deleteVoice(fetchImpl, apiKey, rec.voiceId);
  } catch (e) {
    throw new Error(redact(e?.message ?? e, apiKey));
  }
  clearMyVoice(dataDir);
  return { removed: true };
}
