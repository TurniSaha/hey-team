import { describe, it, expect } from 'vitest';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { extractSample, validateName, cloneVoice, removeVoice } from '../server/clone.mjs';
import { readMyVoice, writeMyVoice } from '../server/voice.mjs';

const KEY = 'sk_TESTKEY_123456';
const tmp = () => mkdtempSync(path.join(tmpdir(), 'clone-'));
const BPS = 8000; // 64 kbit/s mono MP3
const mp3Of = (seconds) => Buffer.alloc(seconds * BPS, 1);
const okRun = (seconds = 60) => () => mp3Of(seconds);

function setup() {
  const dataDir = tmp();
  const file = path.join(dataDir, 'voice.m4a');
  writeFileSync(file, 'x');
  return { dataDir, file };
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const SUB = { can_use_instant_voice_cloning: true, voice_limit: 10, voice_slots_used: 3 };

function fakeFetch(calls, overrides = {}) {
  return async (url, init = {}) => {
    calls.push({ url, init });
    const method = init.method ?? 'GET';
    const key = `${method} ${url.replace('https://api.elevenlabs.io/v1', '')}`;
    if (overrides[key]) return overrides[key]();
    if (key === 'GET /user/subscription') return json(SUB);
    if (key === 'POST /voices/add') return json({ voice_id: 'new1' });
    if (method === 'POST' && url.startsWith('https://api.elevenlabs.io/v1/text-to-speech/new1?output_format=mp3_44100_128')) return new Response(Buffer.from('mp3'), { status: 200 });
    if (method === 'DELETE') return json({ status: 'ok' });
    return json({}, 500);
  };
}

describe('validateName', () => {
  it('trims and accepts letters, spaces, hyphen, apostrophe, dot', () => {
    expect(validateName(" Sam O'Neil ")).toBe("Sam O'Neil");
  });
  it('rejects path-like, quoted, empty and over-long names', () => {
    expect(() => validateName('../x')).toThrow();
    expect(() => validateName('a"b')).toThrow();
    expect(() => validateName('   ')).toThrow();
    expect(() => validateName('a'.repeat(41))).toThrow();
    expect(validateName('a'.repeat(40))).toHaveLength(40);
  });
});

describe('extractSample', () => {
  it('reports a file with no audio stream plainly', () => {
    const run = () => {
      const e = new Error('Command failed');
      e.stderr = Buffer.from('Output file #0 does not contain any stream\n[long ffmpeg dump]');
      throw e;
    };
    expect(() => extractSample('ffmpeg', 'x.mp4', {}, run)).toThrow('This file has no sound');
  });
  it('refuses audio under 30 s', () => {
    expect(() => extractSample('ffmpeg', 'x.m4a', {}, okRun(12))).toThrow(/about a minute/);
  });
  it('measures length after trimming', () => {
    // a 60 s file trimmed to 10..30 yields 20 s: the fake honours -t like ffmpeg does
    const run = (f, a) => mp3Of(Math.min(60 - 10, Number(a[a.indexOf('-t') + 1])));
    expect(() => extractSample('ffmpeg', 'x.m4a', { start: 10, end: 30 }, run)).toThrow(/about a minute/);
  });
  it('passes -ss and caps -t at 180', () => {
    let args;
    const buf = extractSample('ffmpeg', 'x.m4a', { start: 30, end: 400 }, (f, a) => {
      args = a;
      return mp3Of(180);
    });
    expect(args[args.indexOf('-ss') + 1]).toBe('30');
    expect(args[args.indexOf('-t') + 1]).toBe('180');
    expect(Buffer.isBuffer(buf)).toBe(true);
  });
  it('passes a Windows path with spaces as one argv element', () => {
    const p = 'C:\\Users\\Sam Lee\\Downloads\\Voice memo.m4a';
    let args;
    extractSample('ffmpeg', p, {}, (f, a) => {
      args = a;
      return mp3Of(60);
    });
    expect(args.filter((a) => a === p)).toHaveLength(1);
    expect(args[args.indexOf(p) - 1]).toBe('-i');
  });
});

describe('cloneVoice', () => {
  const base = (s, calls, extra = {}) => ({
    apiKey: KEY, dataDir: s.dataDir, ffmpeg: 'ffmpeg', file: s.file, name: 'Sam', consent: true,
    fetchImpl: fakeFetch(calls), run: okRun(), ...extra,
  });

  it('refuses without consent, with no network calls', async () => {
    const s = setup();
    const calls = [];
    await expect(cloneVoice(base(s, calls, { consent: false }))).rejects.toThrow(/own voice.*agree|agree.*own voice/i);
    expect(calls).toHaveLength(0);
  });

  it('rejects a bad name and a missing file before any call', async () => {
    const s = setup();
    const calls = [];
    await expect(cloneVoice(base(s, calls, { name: '../x' }))).rejects.toThrow();
    await expect(cloneVoice(base(s, calls, { file: path.join(s.dataDir, 'nope.m4a') }))).rejects.toThrow(/find/i);
    expect(calls).toHaveLength(0);
  });

  it('checks the plan, uploads, and writes the record', async () => {
    const s = setup();
    const calls = [];
    const res = await cloneVoice(base(s, calls));
    expect(res).toEqual({ voiceId: 'new1', name: 'Sam', replaced: false });
    expect(calls.map((c) => `${c.init.method ?? 'GET'} ${c.url}`)).toEqual([
      'GET https://api.elevenlabs.io/v1/user/subscription',
      'POST https://api.elevenlabs.io/v1/voices/add',
      'POST https://api.elevenlabs.io/v1/text-to-speech/new1?output_format=mp3_44100_128',
    ]);
    const tts = calls[2].init;
    expect(tts.headers).toMatchObject({ 'xi-api-key': KEY, 'Content-Type': 'application/json' });
    expect(JSON.parse(tts.body)).toEqual({ text: 'Testing my new voice.', model_id: 'eleven_v4', voice_settings: { stability: 0.5, similarity_boost: 0.75 } });
    const post = calls[1].init;
    expect(post.headers['xi-api-key']).toBe(KEY);
    expect(post.body).toBeInstanceOf(FormData);
    expect(post.body.get('name')).toBe('Sam (Walkthrough Videos)');
    expect(post.body.get('description')).toBe('Prototype walkthrough narration, cloned with consent');
    expect(post.body.get('remove_background_noise')).toBe('true');
    expect(post.body.getAll('files')).toHaveLength(1);
    const rec = readMyVoice(s.dataDir);
    expect(rec).toMatchObject({ voiceId: 'new1', name: 'Sam' });
    expect(typeof rec.createdAt).toBe('number');
  });

  it('deletes the previous voice after writing the new record', async () => {
    const s = setup();
    writeMyVoice(s.dataDir, { voiceId: 'old1', name: 'Sam', createdAt: 1 });
    const calls = [];
    const res = await cloneVoice(base(s, calls));
    expect(res.replaced).toBe(true);
    expect(calls[3].url).toBe('https://api.elevenlabs.io/v1/voices/old1');
    expect(calls[3].init.method).toBe('DELETE');
    expect(readMyVoice(s.dataDir).voiceId).toBe('new1');
  });

  describe('voice test before saving', () => {
    const VERIFY = 'ElevenLabs wants to verify this voice before it can be used, so it was not saved. Try again with a clear recording of your own voice.';
    const TTS = 'POST /text-to-speech/new1?output_format=mp3_44100_128';
    const deletes = (calls) => calls.filter((c) => c.init.method === 'DELETE').map((c) => c.url);

    it('403 voice_access_denied: verify message, new voice deleted, previous record and voice kept', async () => {
      const s = setup();
      writeMyVoice(s.dataDir, { voiceId: 'old1', name: 'Sam', createdAt: 1 });
      const calls = [];
      const body = { detail: { type: 'authorization_error', code: 'voice_access_denied', message: "Voice 'new1' may violate our Terms of Service and requires verification.", status: 'detected_captcha_voice' } };
      const fetchImpl = fakeFetch(calls, { [TTS]: () => json(body, 403) });
      await expect(cloneVoice(base(s, calls, { fetchImpl }))).rejects.toThrow(VERIFY);
      expect(deletes(calls)).toEqual(['https://api.elevenlabs.io/v1/voices/new1']);
      expect(readMyVoice(s.dataDir)).toMatchObject({ voiceId: 'old1', createdAt: 1 });
    });

    it('mentions of "requires verification" also give the verify message', async () => {
      const s = setup();
      const calls = [];
      const fetchImpl = fakeFetch(calls, { [TTS]: () => new Response('This voice requires verification', { status: 403 }) });
      await expect(cloneVoice(base(s, calls, { fetchImpl }))).rejects.toThrow(VERIFY);
    });

    it('500: other message, new voice deleted, no record written, key redacted', async () => {
      const s = setup();
      const calls = [];
      const fetchImpl = fakeFetch(calls, { [TTS]: () => new Response(`oops ${KEY}`, { status: 500 }) });
      const err = await cloneVoice(base(s, calls, { fetchImpl })).catch((e) => e);
      expect(err.message).toMatch(/^ElevenLabs could not speak with the new voice, so it was not saved: 500 oops/);
      expect(err.message).not.toContain(KEY);
      expect(deletes(calls)).toEqual(['https://api.elevenlabs.io/v1/voices/new1']);
      expect(readMyVoice(s.dataDir)).toBeUndefined();
    });

    it('still throws the test error when deleting the new voice fails', async () => {
      const s = setup();
      const calls = [];
      const fetchImpl = fakeFetch(calls, { [TTS]: () => json({}, 500), 'DELETE /voices/new1': () => json({}, 500) });
      await expect(cloneVoice(base(s, calls, { fetchImpl }))).rejects.toThrow(/could not speak/);
    });
  });

  it('survives a failed delete of the previous voice', async () => {
    const s = setup();
    writeMyVoice(s.dataDir, { voiceId: 'old1', name: 'Sam', createdAt: 1 });
    const calls = [];
    const fetchImpl = fakeFetch(calls, { 'DELETE /voices/old1': () => json({ detail: 'boom' }, 500) });
    const res = await cloneVoice(base(s, calls, { fetchImpl }));
    expect(res.voiceId).toBe('new1');
    expect(readMyVoice(s.dataDir).voiceId).toBe('new1');
  });

  it('says so when the plan cannot clone', async () => {
    const s = setup();
    const calls = [];
    const fetchImpl = fakeFetch(calls, { 'GET /user/subscription': () => json({ ...SUB, can_use_instant_voice_cloning: false }) });
    await expect(cloneVoice(base(s, calls, { fetchImpl }))).rejects.toThrow("This ElevenLabs plan can't clone voices");
    expect(calls.some((c) => c.init.method === 'POST')).toBe(false);
  });

  it('says so when no slots are free', async () => {
    const s = setup();
    const calls = [];
    const fetchImpl = fakeFetch(calls, { 'GET /user/subscription': () => json({ ...SUB, voice_slots_used: 10 }) });
    await expect(cloneVoice(base(s, calls, { fetchImpl }))).rejects.toThrow('Your ElevenLabs account has no free voice slots');
    expect(calls.some((c) => c.init.method === 'POST')).toBe(false);
  });

  it('redacts the key from ElevenLabs error bodies', async () => {
    const s = setup();
    const calls = [];
    const fetchImpl = fakeFetch(calls, { 'POST /voices/add': () => new Response(`bad request for ${KEY}`, { status: 400 }) });
    const err = await cloneVoice(base(s, calls, { fetchImpl })).catch((e) => e);
    expect(err.message).toContain('[key]');
    expect(err.message).not.toContain(KEY);
    expect(readMyVoice(s.dataDir)).toBeUndefined();
  });

  it('redacts the key from extraction errors too', async () => {
    const s = setup();
    const run = () => {
      throw new Error(`ffmpeg died ${KEY}`);
    };
    const err = await cloneVoice(base(s, [], { run })).catch((e) => e);
    expect(err.message).not.toContain(KEY);
  });
});

describe('removeVoice', () => {
  it('reports nothing to remove', async () => {
    const s = setup();
    expect(await removeVoice({ apiKey: KEY, dataDir: s.dataDir, fetchImpl: fakeFetch([]) })).toEqual({ removed: false });
  });
  it('deletes on the account then clears', async () => {
    const s = setup();
    writeMyVoice(s.dataDir, { voiceId: 'v1', name: 'Sam', createdAt: 1 });
    const calls = [];
    expect(await removeVoice({ apiKey: KEY, dataDir: s.dataDir, fetchImpl: fakeFetch(calls) })).toEqual({ removed: true });
    expect(calls[0].url).toBe('https://api.elevenlabs.io/v1/voices/v1');
    expect(readMyVoice(s.dataDir)).toBeUndefined();
  });
  it('treats DELETE 404 as deleted', async () => {
    const s = setup();
    writeMyVoice(s.dataDir, { voiceId: 'v1', name: 'Sam', createdAt: 1 });
    const fetchImpl = fakeFetch([], { 'DELETE /voices/v1': () => json({}, 404) });
    expect(await removeVoice({ apiKey: KEY, dataDir: s.dataDir, fetchImpl })).toEqual({ removed: true });
    expect(readMyVoice(s.dataDir)).toBeUndefined();
  });
  it('keeps the record and redacts when DELETE fails', async () => {
    const s = setup();
    writeMyVoice(s.dataDir, { voiceId: 'v1', name: 'Sam', createdAt: 1 });
    const fetchImpl = fakeFetch([], { 'DELETE /voices/v1': () => new Response(`no ${KEY}`, { status: 500 }) });
    const err = await removeVoice({ apiKey: KEY, dataDir: s.dataDir, fetchImpl }).catch((e) => e);
    expect(err.message).not.toContain(KEY);
    expect(readMyVoice(s.dataDir)?.voiceId).toBe('v1');
  });
});
