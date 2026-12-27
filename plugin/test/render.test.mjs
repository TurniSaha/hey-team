import { describe, it, expect, beforeAll, vi } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { constants as fsc, copyFileSync, renameSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir, uptime } from 'node:os';
import path from 'node:path';
import { resolvePaths } from '../server/settings.mjs';
import { ensureFfmpeg } from '../server/runtime.mjs';
import { elevenLabsEngine, fixSrtTimes, nextOutputName, startVideo, readJob, plainError, followArgo, runJob, writeJob, videoStatus, videoStatusWait } from '../server/render.mjs';

const KEY = 'sk_TESTKEY_123456';
const tmp = (p) => mkdtempSync(path.join(tmpdir(), p));
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'projects', 'index.html');

let ffmpeg;
let mp3;
beforeAll(async () => {
  ({ ffmpeg } = await ensureFfmpeg(resolvePaths(process.env, process.platform).dataDir, process.platform, process.arch));
  mp3 = execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-f', 'mp3', 'pipe:1']);
}, 120_000);

const okFetch = (calls = []) => async (url, init) => {
  calls.push({ url, init });
  return new Response(mp3, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
};

function wavInfo(buf) {
  expect(buf.toString('ascii', 0, 4)).toBe('RIFF');
  expect(buf.toString('ascii', 8, 12)).toBe('WAVE');
  let off = 12;
  const info = {};
  while (off < buf.length - 8) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    // 65534 = WAVE_FORMAT_EXTENSIBLE (ffmpeg's choice for >16-bit PCM); the real code is the SubFormat GUID's first 2 bytes.
    const format = (f) => (f === 65534 ? buf.readUInt16LE(off + 8 + 24) : f);
    if (id === 'fmt ') Object.assign(info, { format: format(buf.readUInt16LE(off + 8)), channels: buf.readUInt16LE(off + 10), rate: buf.readUInt32LE(off + 12), bits: buf.readUInt16LE(off + 22) });
    if (id === 'data') return { ...info, seconds: (buf.length - off - 8) / 4 / info.rate };
    off += 8 + size;
  }
  throw new Error('no data chunk');
}

describe('elevenLabsEngine', () => {
  it('engine posts model_id eleven_v4, voice id and voice_settings to /v1/text-to-speech/{voice}', async () => {
    const calls = [];
    await elevenLabsEngine({ apiKey: KEY, ffmpeg, fetchImpl: okFetch(calls) }).generate('Hello there.', { voice: 'testVoice1', speed: 1 });
    expect(calls).toHaveLength(1);
    const { url, init } = calls[0];
    expect(url).toBe('https://api.elevenlabs.io/v1/text-to-speech/testVoice1?output_format=mp3_44100_128');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'xi-api-key': KEY, 'Content-Type': 'application/json', Accept: 'audio/mpeg' });
    expect(JSON.parse(init.body)).toEqual({ text: 'Hello there.', model_id: 'eleven_v4', voice_settings: { stability: 0.5, similarity_boost: 0.75 } });
  });

  it('its WAV is 24 kHz mono float', async () => {
    const wav = await elevenLabsEngine({ apiKey: KEY, ffmpeg, fetchImpl: okFetch() }).generate('Hi.', { voice: 'v', speed: 1 });
    expect(wavInfo(wav)).toMatchObject({ format: 3, channels: 1, rate: 24000, bits: 32 });
  });

  it('speed 1.35 shortens a clip to 1/1.35 ± 3%', async () => {
    const engine = elevenLabsEngine({ apiKey: KEY, ffmpeg, fetchImpl: okFetch() });
    const normal = wavInfo(await engine.generate('Hi.', { voice: 'v', speed: 1 })).seconds;
    const fast = wavInfo(await engine.generate('Hi.', { voice: 'v', speed: 1.35 })).seconds;
    expect(Math.abs(fast / (normal / 1.35) - 1)).toBeLessThan(0.03);
  });
});

describe('fixSrtTimes', () => {
  it('makes every timestamp exactly three millisecond digits and leaves the narration alone', () => {
    const srt = '1\n00:00:00,020 --> 00:00:05,800.5833333333339\nIt costs 1,25.5 or 00:00:09,76.04.\n\n2\n00:00:06,5.9 --> 00:00:09,76.04166666666606\nBye.\n';
    expect(fixSrtTimes(srt)).toBe('1\n00:00:00,020 --> 00:00:05,800\nIt costs 1,25.5 or 00:00:09,76.04.\n\n2\n00:00:06,005 --> 00:00:09,076\nBye.\n');
  });
});

describe('nextOutputName', () => {
  it('v1, v3 present → v4', () => {
    const dir = tmp('out-');
    for (const f of ['new-project-v1.mp4', 'new-project-v3.mp4', 'other-v9.mp4']) writeFileSync(path.join(dir, f), '');
    expect(nextOutputName(dir, 'new-project')).toBe(path.join(dir, 'new-project-v4.mp4'));
  });
  it('missing folder → v1', () => {
    expect(nextOutputName(path.join(tmp('out-'), 'nope'), 'a')).toMatch(/a-v1\.mp4$/);
  });
});

const settings = () => ({ apiKey: KEY, voiceId: 'testVoice1', speed: 1.35, outputDir: tmp('out-'), dataDir: tmp('data-') });
const script = { slug: 'new-project', prototype: { path: FIXTURE }, steps: [{ say: 'Click New Project.', actions: [{ do: 'click', target: '#new-project' }] }] };

describe('startVideo silent', () => {
  it('writes scenes without text when settings.silent', () => {
    const projectDir = tmp('project-');
    startVideo({ ...settings(), silent: true }, script, { channel: 'chrome', binDir: '/b', spawn: () => ({ pid: process.pid, unref() {} }), projectDir });
    expect(JSON.parse(readFileSync(path.join(projectDir, 'demos', 'new-project.scenes.json'), 'utf8'))).toEqual([{ scene: 's1' }]);
  });
});

describe('startVideo', () => {
  it("second start refused while the first job's pid is alive; allowed once it exits", async () => {
    const s = settings();
    const projectDir = tmp('project-');
    const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)']);
    const spawned = [];
    const fakeSpawn = (cmd, args, opts) => { spawned.push({ cmd, args, opts }); return { pid: sleeper.pid, unref() {} }; };
    const opts = { channel: 'chrome', binDir: '/bin-dir', nodePath: '/data/node/node', spawn: fakeSpawn, projectDir };

    const { jobId } = startVideo(s, script, opts);
    expect(readJob(s.dataDir, jobId)).toMatchObject({ id: jobId, slug: 'new-project', pid: sleeper.pid, state: 'voicing' });
    expect(spawned[0].cmd).toBe('/data/node/node');
    expect(spawned[0].args).toEqual([expect.stringMatching(/render-job\.mjs$/), jobId]);
    expect(spawned[0].opts).toMatchObject({ detached: true, env: expect.objectContaining({ WALKTHROUGH_CHANNEL: 'chrome' }) });
    expect(readFileSync(path.join(projectDir, 'demos', 'new-project.demo.ts'), 'utf8')).toContain('#new-project');
    expect(JSON.parse(readFileSync(path.join(projectDir, 'demos', 'new-project.scenes.json'), 'utf8'))).toEqual([{ scene: 's1', text: 'Click New Project.' }]);

    expect(() => startVideo(s, script, opts)).toThrow(/already/);

    const exited = new Promise((r) => sleeper.on('exit', r));
    sleeper.kill();
    await exited;
    expect(startVideo(s, script, opts).jobId).not.toBe(jobId);
  });
});

describe('startVideo on a website', () => {
  const noSpawn = () => ({ pid: process.pid, unref() {} });
  const site = { ...script, prototype: { url: 'https://app.example.test/home' } };

  it('passes the saved login for that site into the recording, and only the file path', () => {
    const s = settings();
    const file = path.join(s.dataDir, 'logins', 'app.example.test.json');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ cookies: [{ name: 'sid', value: 'SECRET-SESSION' }], origins: [] }));
    const projectDir = tmp('project-');
    startVideo(s, site, { channel: 'chrome', binDir: '/b', spawn: noSpawn, projectDir });
    const demo = readFileSync(path.join(projectDir, 'demos', 'new-project.demo.ts'), 'utf8');
    expect(demo).toContain(JSON.stringify(file).slice(1, -1));
    expect(demo).not.toContain('SECRET-SESSION');
  });

  it('records signed out when there is no saved login', () => {
    const projectDir = tmp('project-');
    startVideo(settings(), site, { channel: 'chrome', binDir: '/b', spawn: noSpawn, projectDir });
    expect(readFileSync(path.join(projectDir, 'demos', 'new-project.demo.ts'), 'utf8')).not.toContain('"login"');
  });
});

describe('voice carried to the render process', () => {
  const noSpawn = () => ({ pid: process.pid, unref() {} });

  it('startVideo writes the chosen voiceId into the job record', () => {
    const s = { ...settings(), voiceId: 'v-chosen' };
    const { jobId } = startVideo(s, script, { channel: 'chrome', binDir: '/b', spawn: noSpawn, projectDir: tmp('project-') });
    expect(readJob(s.dataDir, jobId).voiceId).toBe('v-chosen');
  });

  it("runJob uses the job's voiceId, not settings (the child's settings have none)", async () => {
    const s = { ...settings(), voiceId: 'v-from-job' };
    const { jobId } = startVideo(s, script, { channel: 'chrome', binDir: '/b', spawn: noSpawn, projectDir: tmp('project-') });
    const { voiceId, ...childSettings } = s;
    let config;
    const pipeline = async (_slug, c) => { config = c; throw new Error('stop'); };
    await runJob({ settings: childSettings, id: jobId, channel: 'chrome', ffmpeg, pipeline });
    expect(config.tts.defaultVoice).toBe('v-from-job');
  });

  it('runJob fails plainly when the job has no voiceId, without calling the pipeline', async () => {
    const s = settings();
    const { jobId } = startVideo(s, script, { channel: 'chrome', binDir: '/b', spawn: noSpawn, projectDir: tmp('project-') });
    const { voiceId, ...rest } = readJob(s.dataDir, jobId);
    writeJob(s.dataDir, rest);
    const pipeline = vi.fn();
    await runJob({ settings: s, id: jobId, channel: 'chrome', ffmpeg, pipeline });
    expect(pipeline).not.toHaveBeenCalled();
    expect(readJob(s.dataDir, jobId)).toMatchObject({ state: 'failed', error: expect.stringMatching(/voice/i) });
  });
});

describe('plainError', () => {
  it('plainError maps 401 → "ElevenLabs rejected the key", voice_not_found → "…can\'t use this voice", quota_exceeded → "…out of credits", passes "Step N: …" through unchanged', () => {
    expect(plainError('ElevenLabs 401: {"detail":{"status":"invalid_api_key"}}')).toBe('ElevenLabs rejected the key');
    expect(plainError('ElevenLabs 400: {"detail":{"status":"voice_not_found"}}')).toBe("ElevenLabs can't use this voice");
    expect(plainError('ElevenLabs 404: {"detail":"Not found"}')).toBe("ElevenLabs can't use this voice");
    expect(plainError('ElevenLabs 401: {"detail":{"status":"quota_exceeded"}}')).toBe('ElevenLabs is out of credits');
    expect(plainError('ElevenLabs 403: {"detail":{"code":"voice_access_denied"}}')).toBe('ElevenLabs wants to verify this voice before it can be used. Open the voice on elevenlabs.io, or use the generic voice.');
    expect(plainError('ElevenLabs 402: {"detail":{"code":"paid_plan_required"}}')).toMatch(/^Your ElevenLabs plan can't use this voice/);
    expect(plainError('Step 3: couldn\'t find "#save"')).toBe('Step 3: couldn\'t find "#save"');
    expect(plainError('Playwright recording failed:\n  1) new-project\n    Error: Step 3: couldn\'t find "#save"\n      at act')).toBe('Step 3: couldn\'t find "#save"');
    expect(plainError('ENOSPC: no space left on device\n    at write')).toMatch(/^The video couldn't be made: ENOSPC: no space left on device$/);
  });
});

describe('secrets', () => {
  it('no error or job file contains the key', async () => {
    const echo = async () => new Response(`{"detail":{"status":"invalid_api_key","message":"bad key ${KEY}"}}`, { status: 401 });
    const err = await elevenLabsEngine({ apiKey: KEY, ffmpeg, fetchImpl: echo }).generate('Hi.', { voice: 'v', speed: 1 }).catch((e) => e);
    expect(err.message).toMatch(/^ElevenLabs 401: /);
    expect(err.message).not.toContain(KEY);

    const s = settings();
    const sleeper = { pid: process.pid, unref() {} };
    const { jobId } = startVideo(s, script, { channel: 'chrome', binDir: '/b', spawn: () => sleeper, projectDir: tmp('project-') });
    const pipeline = async () => { console.log(`using ${KEY}`); throw new Error(`boom ${KEY}`); };
    await runJob({ settings: s, id: jobId, channel: 'chrome', ffmpeg, pipeline });
    const job = readJob(s.dataDir, jobId);
    expect(job.state).toBe('failed');
    for (const f of readdirSync(path.join(s.dataDir, 'jobs'))) expect(readFileSync(path.join(s.dataDir, 'jobs', f), 'utf8')).not.toContain(KEY);
  });
});

describe('followArgo', () => {
  it('job state follows Argo output: 🎙️ voicing, 🎬 recording, 🎞️ exporting, 🎯 <scene> as step', () => {
    let job = { id: 'x', state: 'voicing' };
    const seen = [];
    for (const chunk of ['🎙️  Brewing voiceover clips...\n  ▸ s1 (cached)\n', '🎬 Rolling camera...\n', '    🎯 s1\n', '    🎯 s2\n', '🎞️  Cutting the final take...\n']) {
      job = followArgo(job, chunk);
      seen.push([job.state, job.step]);
    }
    expect(seen).toEqual([['voicing', undefined], ['recording', undefined], ['recording', 's1'], ['recording', 's2'], ['exporting', 's2']]);
  });
  it('returns the same object when nothing changes', () => {
    const job = { state: 'recording' };
    expect(followArgo(job, 'random line\n')).toBe(job);
  });
});

describe('stale jobs', () => {
  const deadPid = () => { const r = spawn(process.execPath, ['-e', '']); return new Promise((res) => r.on('exit', () => res(r.pid))); };
  const jobBase = { id: 'j1', slug: 'new-project', state: 'recording', startedAt: Date.now() };

  it('video_status marks a job with a dead pid failed and writes it back', async () => {
    const s = settings();
    writeJob(s.dataDir, { ...jobBase, pid: await deadPid() });
    const st = videoStatus(s.dataDir, 'j1');
    expect(st).toMatchObject({ state: 'failed', error: 'The video job stopped unexpectedly' });
    expect(readJob(s.dataDir, 'j1')).toMatchObject({ state: 'failed', error: 'The video job stopped unexpectedly' });
  });

  it('a live pid from before the last reboot belongs to another program, so a new video can start', () => {
    const s = settings();
    writeJob(s.dataDir, { ...jobBase, pid: process.pid, startedAt: Date.now() - uptime() * 1000 - 60000 });
    const { jobId } = startVideo(s, script, { channel: 'chrome', binDir: '/b', spawn: () => ({ pid: process.pid, unref() {} }), projectDir: tmp('project-') });
    expect(jobId).not.toBe('j1');
    expect(readJob(s.dataDir, 'j1').state).toBe('failed');
  });

  it('a long render is left alone however long it has been running', () => {
    const s = settings();
    writeJob(s.dataDir, { ...jobBase, pid: process.pid, startedAt: Math.max(Date.now() - 5 * 3600 * 1000, Date.now() - uptime() * 1000 + 60000) });
    expect(videoStatus(s.dataDir, 'j1').state).toBe('recording');
  });
});

describe('output copy', () => {
  it('COPYFILE_EXCL never overwrites, and runJob keeps an existing v1', async () => {
    const dir = tmp('copy-');
    writeFileSync(path.join(dir, 'a'), 'new');
    writeFileSync(path.join(dir, 'b'), 'old');
    expect(() => copyFileSync(path.join(dir, 'a'), path.join(dir, 'b'), fsc.COPYFILE_EXCL)).toThrow();
    expect(readFileSync(path.join(dir, 'b'), 'utf8')).toBe('old');

    const s = settings();
    writeFileSync(path.join(s.outputDir, 'new-project-v1.mp4'), 'keep');
    const { jobId } = startVideo(s, script, { channel: 'chrome', binDir: '/b', spawn: () => ({ pid: process.pid, unref() {} }), projectDir: tmp('project-') });
    await runJob({ settings: s, id: jobId, channel: 'chrome', ffmpeg, pipeline: async () => path.join(dir, 'a') });
    expect(readFileSync(path.join(s.outputDir, 'new-project-v1.mp4'), 'utf8')).toBe('keep');
    expect(readJob(s.dataDir, jobId).output).toMatch(/new-project-v2\.mp4$/);
  });
});

describe('videoStatusWait (long poll)', () => {
  const base = { id: 'w1', slug: 'new-project', state: 'voicing', pid: process.pid, startedAt: Date.now() };

  it('returns as soon as the state changes', async () => {
    const s = settings();
    writeJob(s.dataDir, base);
    setTimeout(() => writeJob(s.dataDir, { ...base, state: 'recording' }), 1000);
    const t = Date.now();
    const st = await videoStatusWait(s.dataDir, 'w1', { capMs: 10000, pollMs: 50 });
    expect(st.state).toBe('recording');
    expect(Date.now() - t).toBeGreaterThanOrEqual(900);
    expect(Date.now() - t).toBeLessThan(3000);
  });

  it('returns when only the step changes', async () => {
    const s = settings();
    writeJob(s.dataDir, { ...base, state: 'recording', step: 's1' });
    setTimeout(() => writeJob(s.dataDir, { ...base, state: 'recording', step: 's2' }), 300);
    expect((await videoStatusWait(s.dataDir, 'w1', { capMs: 10000, pollMs: 50 })).step).toBe('s2');
  });

  it('returns at the cap when nothing changes, and at once for a finished job', async () => {
    const s = settings();
    writeJob(s.dataDir, base);
    let t = Date.now();
    expect((await videoStatusWait(s.dataDir, 'w1', { capMs: 400, pollMs: 50 })).state).toBe('voicing');
    expect(Date.now() - t).toBeGreaterThanOrEqual(350);
    writeJob(s.dataDir, { ...base, state: 'done', output: '/x.mp4' });
    t = Date.now();
    expect((await videoStatusWait(s.dataDir, 'w1', { capMs: 5000, pollMs: 50 })).state).toBe('done');
    expect(Date.now() - t).toBeLessThan(300);
  });
});

describe('job file writes', () => {
  const busy = () => Object.assign(new Error('busy'), { code: 'EBUSY' });

  it('final done state survives a rename that fails once; a failing progress save never reaches Argo', async () => {
    const dir = tmp('copy-');
    writeFileSync(path.join(dir, 'a'), 'mp4');
    const s = settings();
    const { jobId } = startVideo(s, script, { channel: 'chrome', binDir: '/b', spawn: () => ({ pid: process.pid, unref() {} }), projectDir: tmp('project-') });
    let calls = 0;
    // call 1 = start-of-run save, 2 = progress save (throws, swallowed), 3 = final save (throws once, retried), 4 = retry
    const rename = (from, to) => {
      calls += 1;
      if (calls === 2 || calls === 3) throw busy();
      return renameSync(from, to);
    };
    const pipeline = async () => { console.log('🎬 Rolling camera...'); return path.join(dir, 'a'); };
    await runJob({ settings: s, id: jobId, channel: 'chrome', ffmpeg, pipeline, rename });
    expect(calls).toBe(4);
    expect(readJob(s.dataDir, jobId).state).toBe('done');
  });
});
