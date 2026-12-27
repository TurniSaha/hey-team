import { execFileSync, spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, constants as fsConstants, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withBinOnPath } from './runtime.mjs';
import { parseScript, generateDemo } from './script.mjs';
import { resolvePrototype } from './prototype.mjs';
import { withLogin } from './login.mjs';

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
// Inside the plugin so generated demos resolve the bundled node_modules.
export const PROJECT_DIR = path.join(SERVER_DIR, '..', 'project');
const RENDER_JOB = path.join(SERVER_DIR, 'render-job.mjs');
const PROTOTYPE_MODULE_URL = pathToFileURL(path.join(SERVER_DIR, 'prototype.mjs')).href;
const MODEL = 'eleven_v4';
export const ttsBody = (text) => JSON.stringify({ text, model_id: MODEL, voice_settings: { stability: 0.5, similarity_boost: 0.75 } });
const TERMINAL = new Set(['done', 'failed']);
const STOPPED = 'The video job stopped unexpectedly';

export const redact = (text, key) => (key ? String(text).split(key).join('[key]') : String(text));

// ElevenLabs TTS as an Argo engine: returns mono 32-bit float 24 kHz WAV, sped up with atempo (pitch kept).
export function elevenLabsEngine({ apiKey, ffmpeg, fetchImpl = fetch }) {
  return {
    describe: () => ({ engine: 'elevenlabs', model: MODEL }),
    async generate(text, { voice, speed = 1 }) {
      const res = await fetchImpl(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voice)}?output_format=mp3_44100_128`, {
        method: 'POST',
        headers: { 'xi-api-key': apiKey, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
        body: ttsBody(text),
      });
      if (!res.ok) throw new Error(redact(`ElevenLabs ${res.status}: ${(await res.text()).slice(0, 300)}`, apiKey));
      const mp3 = Buffer.from(await res.arrayBuffer());
      const tempo = speed === 1 ? [] : ['-filter:a', `atempo=${speed}`];
      return execFileSync(ffmpeg, ['-v', 'error', '-i', 'pipe:0', ...tempo, '-f', 'wav', '-acodec', 'pcm_f32le', '-ac', '1', '-ar', '24000', 'pipe:1'], {
        input: mp3,
        maxBuffer: 100 * 1024 * 1024,
      });
    },
  };
}

// Argo writes fractional, unpadded milliseconds ("00:00:09,76.04"); SRT needs exactly three digits ("00:00:09,076").
export const fixSrtTimes = (srt) => srt.replace(/^\d\d:.* --> .*$/gm, (line) => line.replace(/,(\d+)(?:\.\d+)?/g, (_, ms) => `,${ms.padStart(3, '0')}`));

export function nextOutputName(dir, slug) {
  const re = new RegExp(`^${slug}-v(\\d+)\\.mp4$`);
  const used = existsSync(dir) ? readdirSync(dir).map((f) => re.exec(f)?.[1]).filter(Boolean).map(Number) : [];
  return path.join(dir, `${slug}-v${Math.max(0, ...used) + 1}.mp4`);
}

const jobsDir = (dataDir) => path.join(dataDir, 'jobs');
const jobPath = (dataDir, id) => {
  if (!/^[a-z0-9-]+$/.test(id)) throw new Error(`Unknown video job "${id}".`);
  return path.join(jobsDir(dataDir), `${id}.json`);
};

export function readJob(dataDir, id) {
  const file = jobPath(dataDir, id);
  if (!existsSync(file)) throw new Error(`Unknown video job "${id}".`);
  return JSON.parse(readFileSync(file, 'utf8'));
}

export function writeJob(dataDir, job, rename = renameSync) {
  const file = jobPath(dataDir, job.id);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(job, null, 2));
  rename(`${file}.tmp`, file);
}

const RENAME_RETRY = new Set(['EPERM', 'EBUSY', 'EACCES']);

// On Windows the rename can fail while another process briefly holds the file; retry before giving up.
function writeJobRetrying(dataDir, job, rename, attempts = 5, delayMs = 100) {
  for (let i = 1; ; i += 1) {
    try {
      return writeJob(dataDir, job, rename);
    } catch (e) {
      if (i >= attempts || !RENAME_RETRY.has(e?.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
    }
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// A non-terminal job with a dead pid, or started before the last reboot (its pid may now be another
// program's), is marked failed on disk. No age limit: a long video can take hours to render.
const bootedAt = () => Date.now() - os.uptime() * 1000;
function reap(dataDir, job) {
  if (TERMINAL.has(job.state)) return job;
  if (job.pid && alive(job.pid) && job.startedAt >= bootedAt()) return job;
  const failed = { ...job, state: 'failed', error: STOPPED };
  writeJob(dataDir, failed);
  return failed;
}

const isActive = (job) => !TERMINAL.has(job.state);

function activeJob(dataDir) {
  if (!existsSync(jobsDir(dataDir))) return undefined;
  return readdirSync(jobsDir(dataDir))
    .filter((f) => f.endsWith('.json'))
    .map((f) => reap(dataDir, readJob(dataDir, f.slice(0, -5))))
    .find(isActive);
}

// Writes the demo pair and spawns the detached render. The key reaches the child only through its env.
export function startVideo(settings, input, { channel, binDir, nodePath, spawn = nodeSpawn, projectDir = PROJECT_DIR }) {
  const script = parseScript(input);
  const busy = activeJob(settings.dataDir);
  if (busy) throw new Error(`A video is already being made (job ${busy.id}, "${busy.slug}"). Wait for it to finish, then try again.`);

  // A website's saved login reaches the recording as a file path; the session cookies stay in that file.
  const generated = generateDemo(script, withLogin(resolvePrototype(script.prototype), settings.dataDir), PROTOTYPE_MODULE_URL);
  const { demoTs } = generated;
  const scenes = settings.silent ? generated.scenes.map(({ scene }) => ({ scene })) : generated.scenes;
  const demosDir = path.join(projectDir, 'demos');
  mkdirSync(demosDir, { recursive: true });
  writeFileSync(path.join(demosDir, `${script.slug}.demo.ts`), demoTs);
  writeFileSync(path.join(demosDir, `${script.slug}.scenes.json`), JSON.stringify(scenes, null, 2));

  const id = randomUUID();
  const job = { id, slug: script.slug, state: 'voicing', startedAt: Date.now(), voiceId: settings.voiceId };
  writeJob(settings.dataDir, job);
  const log = openSync(path.join(jobsDir(settings.dataDir), `${id}.log`), 'w');
  try {
    // Not process.execPath: inside Claude Desktop that is the app binary, which cannot run Node scripts.
    const child = spawn(nodePath, [RENDER_JOB, id], {
      cwd: projectDir,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', log, log],
      env: withBinOnPath({ ...process.env, WALKTHROUGH_CHANNEL: channel }, binDir, process.platform),
    });
    child.unref();
    writeJob(settings.dataDir, { ...job, pid: child.pid });
  } finally {
    closeSync(log);
  }
  return { jobId: id };
}

export function plainError(message) {
  const step = /(?:^|\s)(Step \d+: [^\n]*)/.exec(message);
  if (step) return step[1];
  if (message.includes('voice_access_denied')) return 'ElevenLabs wants to verify this voice before it can be used. Open the voice on elevenlabs.io, or use the generic voice.';
  if (/paid_plan_required|^ElevenLabs 402/.test(message)) return "Your ElevenLabs plan can't use this voice through the API. Upgrade the plan, or put the ID of a voice you own in the plugin's voice setting";
  if (message.includes('quota_exceeded')) return 'ElevenLabs is out of credits';
  if (message.includes('voice_not_found') || message.startsWith('ElevenLabs 404')) return "ElevenLabs can't use this voice";
  if (message.startsWith('ElevenLabs 401')) return 'ElevenLabs rejected the key';
  return `The video couldn't be made: ${message.trim().split('\n')[0]}`;
}

const PROGRESS = [
  [/^🎙️/u, () => ({ state: 'voicing' })],
  [/^🎬/u, () => ({ state: 'recording' })],
  [/^🎞️/u, () => ({ state: 'exporting' })],
  [/^\s*🎯 (\S+)/u, (m) => ({ step: m[1] })],
];

// Maps Argo's stdout lines to job fields. Returns the same object when nothing changed.
export function followArgo(job, chunk) {
  let next = job;
  for (const line of String(chunk).split('\n')) {
    for (const [re, patch] of PROGRESS) {
      const m = re.exec(line);
      if (m) next = { ...next, ...patch(m) };
    }
  }
  return next;
}

// Redacts the key from everything this process prints, and feeds stdout to `onText`.
function tapOutput(key, onText) {
  const originals = [process.stdout.write, process.stderr.write];
  for (const [stream, write] of [[process.stdout, originals[0]], [process.stderr, originals[1]]]) {
    stream.write = (chunk, ...rest) => {
      const clean = redact(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk, key);
      if (stream === process.stdout) onText(clean);
      return write.call(stream, clean, ...rest);
    };
  }
  return () => {
    [process.stdout.write, process.stderr.write] = originals;
  };
}

export function buildConfig(settings, channel, ffmpeg) {
  return {
    baseURL: 'http://prototype.test',
    demosDir: 'demos',
    outputDir: 'videos',
    tts: { engine: elevenLabsEngine({ apiKey: settings.apiKey, ffmpeg }), defaultVoice: settings.voiceId, defaultSpeed: settings.speed },
    video: {
      width: 1920,
      height: 1080,
      fps: 30,
      browser: 'chromium',
      browserChannel: channel,
      captureMode: 'jpeg-stitch',
      cursorHighlight: { mode: 'click', radius: 24, opacity: 0.6 },
    },
    export: { preset: 'fast', crf: 18, audio: { loudnorm: true } }, // -16 LUFS: cloned voices can come back very quiet
  };
}

// Body of the detached child. `pipeline(slug, config)` renders and returns the mp4 path (Argo's runPipeline).
export async function runJob({ settings, id, channel, ffmpeg, pipeline, rename = renameSync }) {
  const { dataDir, apiKey } = settings;
  let job = { ...readJob(dataDir, id), pid: process.pid };
  const save = (next) => {
    job = next;
    writeJobRetrying(dataDir, job, rename);
  };
  save(job);
  // Progress saves come from inside Argo's stdout: a failed one must never abort a paid render.
  const restore = tapOutput(apiKey, (text) => {
    const next = followArgo(job, text);
    if (next === job) return;
    job = next;
    try {
      writeJob(dataDir, job, rename);
    } catch {
      // best effort; the next progress line or the final save persists it
    }
  });
  try {
    // The parent resolved the voice; the child's own settings carry none, so the job record is the only source.
    if (!job.voiceId) throw new Error('No narration voice was passed to the video job');
    const mp4 = path.resolve(await pipeline(job.slug, buildConfig({ ...settings, voiceId: job.voiceId }, channel, ffmpeg)));
    mkdirSync(settings.outputDir, { recursive: true });
    const output = nextOutputName(settings.outputDir, job.slug);
    copyFileSync(mp4, output, fsConstants.COPYFILE_EXCL);
    const srt = mp4.replace(/\.mp4$/, '.srt');
    if (existsSync(srt)) writeFileSync(output.replace(/\.mp4$/, '.srt'), fixSrtTimes(readFileSync(srt, 'utf8')), { flag: 'wx' });
    save({ ...job, state: 'done', output });
  } catch (e) {
    const message = redact(e?.message ?? e, apiKey);
    console.error(message);
    save({ ...job, state: 'failed', error: plainError(message) });
  } finally {
    restore();
  }
}

const WAIT_CAP_MS = 25000;
const WAIT_POLL_MS = 500;

// Long poll: resolves with the status as soon as state or step changes (or the job ends), else after capMs.
export async function videoStatusWait(dataDir, id, { capMs = WAIT_CAP_MS, pollMs = WAIT_POLL_MS } = {}) {
  const first = videoStatus(dataDir, id);
  if (TERMINAL.has(first.state)) return first;
  const deadline = Date.now() + capMs;
  for (;;) {
    await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(0, deadline - Date.now()))));
    const now = videoStatus(dataDir, id);
    if (now.state !== first.state || now.step !== first.step || TERMINAL.has(now.state) || Date.now() >= deadline) return now;
  }
}

export function videoStatus(dataDir, id) {
  const job = reap(dataDir, readJob(dataDir, id));
  return {
    state: job.state,
    step: job.step,
    elapsedSeconds: Math.round((Date.now() - job.startedAt) / 1000),
    output: job.output,
    error: job.error,
  };
}
