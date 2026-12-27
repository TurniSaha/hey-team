import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSetupReport } from '../server/setup-report.mjs';

const good = { pickBrowser: async () => 'chrome', ensureFfmpeg: async () => ({}), ensureNode: async () => '/n' };

const home = () => fs.mkdtempSync(path.join(os.tmpdir(), 'walkthrough-sr-'));

describe('buildSetupReport', () => {
  it('reports everything ok with key "set" and never the key value', async () => {
    const r = await buildSetupReport({ ELEVENLABS_API_KEY: 'SECRET123', HOME: home() }, 'darwin', 'arm64', good);
    expect(r.ok).toBe(true);
    expect(r.text).toContain('ElevenLabs key: set');
    expect(r.text).toContain('Voice: generic (no clone yet - say "clone my voice")');
    expect(r.text).toContain('Browser: chrome');
    expect(r.text).toContain('ffmpeg: ready');
    expect(r.text).toContain('Node.js: ready');
    expect(r.text).not.toContain('SECRET123');
  });
  it('WALKTHROUGH_SILENT=1 does not require a key', async () => {
    const r = await buildSetupReport({ WALKTHROUGH_SILENT: '1', HOME: home() }, 'darwin', 'arm64', good);
    expect(r.ok).toBe(true);
  });
  it('shows a personal voice by name', async () => {
    const h = home();
    const dir = path.join(h, 'Library', 'Application Support', 'Walkthrough Videos');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'my-voice.json'), JSON.stringify({ voiceId: 'v1', name: 'Sam', createdAt: 1 }));
    const r = await buildSetupReport({ ELEVENLABS_API_KEY: 'k', HOME: h }, 'darwin', 'arm64', good);
    expect(r.text).toContain('Voice: your voice (Sam)');
  });
  it('reports every failure at once instead of stopping at the first', async () => {
    const bad = { pickBrowser: async () => { throw new Error('Install Google Chrome'); }, ensureFfmpeg: async () => { throw new Error('offline'); }, ensureNode: async () => { throw new Error('offline'); } };
    const r = await buildSetupReport({ HOME: home() }, 'darwin', 'arm64', bad);
    expect(r.ok).toBe(false);
    expect(r.text).toContain('ElevenLabs key: PROBLEM - missing');
    expect(r.text).toContain('Browser: PROBLEM - Install Google Chrome');
    expect(r.text).toContain('ffmpeg: PROBLEM - offline');
    expect(r.text).toContain('Node.js: PROBLEM - offline');
    expect(r.text).toContain('Speed: 1.35');
  });
});
