import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GENERIC_VOICE_ID, readMyVoice, writeMyVoice, clearMyVoice, resolveVoice } from '../server/voice.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'walkthrough-voice-'));
const file = (dir) => path.join(dir, 'my-voice.json');

describe('resolveVoice', () => {
  it('defaults to generic with no record', () => {
    expect(resolveVoice(tmp(), {}, undefined)).toEqual({ voiceId: 'QtY3JBOUKEB5xzrRfOKc', label: 'generic' });
    expect(GENERIC_VOICE_ID).toBe('QtY3JBOUKEB5xzrRfOKc');
  });
  it('prefers the personal record, unless generic is chosen', () => {
    const dir = tmp();
    writeMyVoice(dir, { voiceId: 'v1', name: 'Sam', createdAt: 1 });
    expect(resolveVoice(dir, {}, undefined)).toEqual({ voiceId: 'v1', label: 'your voice (Sam)' });
    expect(resolveVoice(dir, {}, 'mine')).toEqual({ voiceId: 'v1', label: 'your voice (Sam)' });
    expect(resolveVoice(dir, {}, 'generic')).toEqual({ voiceId: GENERIC_VOICE_ID, label: 'generic' });
  });
  it('the voice ID setting replaces the built-in generic voice, but not a cloned one', () => {
    const dir = tmp();
    const env = { WALKTHROUGH_VOICE_ID: ' abc123 ' };
    expect(resolveVoice(dir, env, undefined).voiceId).toBe('abc123');
    expect(resolveVoice(dir, { WALKTHROUGH_VOICE_ID: '  ' }, undefined).voiceId).toBe(GENERIC_VOICE_ID);
    writeMyVoice(dir, { voiceId: 'v1', name: 'Sam', createdAt: 1 });
    expect(resolveVoice(dir, env, undefined).voiceId).toBe('v1');
    expect(resolveVoice(dir, env, 'generic').voiceId).toBe('abc123');
  });
  it('"mine" with no record throws pointing at clone_voice', () => {
    expect(() => resolveVoice(tmp(), {}, 'mine')).toThrow(/clone_voice/);
  });
  it('treats a corrupt record as no voice', () => {
    const dir = tmp();
    fs.writeFileSync(file(dir), '{not json');
    expect(readMyVoice(dir)).toBeUndefined();
    expect(resolveVoice(dir, {}, undefined)).toEqual({ voiceId: GENERIC_VOICE_ID, label: 'generic' });
  });
  it('treats a record without voiceId as no voice', () => {
    const dir = tmp();
    fs.writeFileSync(file(dir), JSON.stringify({ name: 'x' }));
    expect(readMyVoice(dir)).toBeUndefined();
  });
});

describe('write/clear', () => {
  it('writes atomically (no .part left) and clear is idempotent', () => {
    const dir = tmp();
    writeMyVoice(dir, { voiceId: 'v', name: 'N', createdAt: 2 });
    expect(fs.readdirSync(dir)).toEqual(['my-voice.json']);
    clearMyVoice(dir);
    expect(fs.existsSync(file(dir))).toBe(false);
    expect(() => clearMyVoice(tmp())).not.toThrow();
  });
  it('creates the data dir if missing', () => {
    const dir = path.join(tmp(), 'nested');
    writeMyVoice(dir, { voiceId: 'v', name: 'N', createdAt: 2 });
    expect(readMyVoice(dir).voiceId).toBe('v');
  });
});
