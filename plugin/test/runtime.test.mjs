import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { pickBrowserChannel, ensureFfmpeg, ensureNode, withBinOnPath, FFMPEG_SOURCES, NODE_SOURCES } from '../server/runtime.mjs';

describe('pickBrowserChannel', () => {
  it('prefers chrome, falls back to msedge, else throws "Install Google Chrome"', async () => {
    expect(await pickBrowserChannel(async () => {})).toBe('chrome');
    expect(await pickBrowserChannel(async (ch) => { if (ch === 'chrome') throw new Error('x'); })).toBe('msedge');
    await expect(pickBrowserChannel(async () => { throw new Error('sandbox denied'); })).rejects.toThrow(/Install Google Chrome.*sandbox denied/);
  });
});

const gz = (s) => gzipSync(Buffer.from(s));
const sha = (b) => createHash('sha256').update(b).digest('hex');
const fakeSources = () => {
  const files = { 'http://f/ffmpeg': gz('FFMPEG'), 'http://f/ffprobe': gz('FFPROBE') };
  return {
    files,
    sources: { 'darwin-arm64': { ffmpeg: { url: 'http://f/ffmpeg', sha256: sha(files['http://f/ffmpeg']) }, ffprobe: { url: 'http://f/ffprobe', sha256: sha(files['http://f/ffprobe']) } } },
  };
};

describe('ensureFfmpeg', () => {
  it('downloads ffmpeg+ffprobe once (fake fetch: 2 calls, then 0 on the second run)', async () => {
    const { files, sources } = fakeSources();
    let calls = 0;
    const fetchImpl = async (url) => { calls++; return new Response(files[url]); };
    const dir = mkdtempSync(join(tmpdir(), 'walkthrough-'));
    const r1 = await ensureFfmpeg(dir, 'darwin', 'arm64', fetchImpl, sources);
    expect(calls).toBe(2);
    expect(r1.ffmpeg).toBe(join(r1.binDir, 'ffmpeg'));
    const r2 = await ensureFfmpeg(dir, 'darwin', 'arm64', fetchImpl, sources);
    expect(calls).toBe(2);
    expect(r2).toEqual(r1);
  });
  it('rejects a sha256 mismatch', async () => {
    const { sources } = fakeSources();
    const fetchImpl = async () => new Response(gz('TAMPERED'));
    const dir = mkdtempSync(join(tmpdir(), 'walkthrough-'));
    await expect(ensureFfmpeg(dir, 'darwin', 'arm64', fetchImpl, sources)).rejects.toThrow('sha256');
  });
});

/** A minimal ustar archive: one 512-byte header per entry, data padded to 512. */
function tar(entries) {
  const blocks = [];
  for (const [name, body] of entries) {
    const h = Buffer.alloc(512);
    h.write(name, 0);
    h.write('0000755\0', 100);
    h.write(body.length.toString(8).padStart(11, '0') + '\0', 124);
    h.write('0', 156);
    h.write('ustar\0' + '00', 257);
    h.fill(' ', 148, 156);
    let sum = 0; for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    blocks.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}
describe('download sources', () => {
  it('cover the same platforms for ffmpeg and Node, linux-x64 included', () => {
    expect(Object.keys(FFMPEG_SOURCES).sort()).toEqual(Object.keys(NODE_SOURCES).sort());
    expect(FFMPEG_SOURCES['linux-x64'].ffmpeg.url).toMatch(/ffmpeg-linux-x64\.gz$/);
    expect(NODE_SOURCES['linux-x64'].entry).toBe('node-v22.23.4-linux-x64/bin/node');
    for (const s of Object.values(NODE_SOURCES)) expect(s.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});
describe('ensureNode', () => {
  it('extracts bin/node from the darwin tarball once, executable, then reuses it', async () => {
    const archive = gzipSync(tar([['node-v1-darwin-arm64/README.md', Buffer.from('x')], ['node-v1-darwin-arm64/bin/node', Buffer.from('NODE')]]));
    const sources = { 'darwin-arm64': { url: 'u', sha256: sha(archive), entry: 'node-v1-darwin-arm64/bin/node' } };
    let calls = 0;
    const fetchImpl = async () => { calls++; return new Response(archive); };
    const dir = mkdtempSync(join(tmpdir(), 'walkthrough-'));
    const p = await ensureNode(dir, 'darwin', 'arm64', fetchImpl, sources);
    expect(readFileSync(p, 'utf8')).toBe('NODE');
    // Windows has no executable mode bits.
    if (process.platform !== 'win32') expect(statSync(p).mode & 0o111).toBeTruthy();
    expect(await ensureNode(dir, 'darwin', 'arm64', fetchImpl, sources)).toBe(p);
    expect(calls).toBe(1);
  });
  it('writes the windows node.exe as downloaded', async () => {
    const exe = Buffer.from('MZ-node');
    const sources = { 'win32-x64': { url: 'u', sha256: sha(exe) } };
    const dir = mkdtempSync(join(tmpdir(), 'walkthrough-'));
    const p = await ensureNode(dir, 'win32', 'x64', async () => new Response(exe), sources);
    expect(p.endsWith('node.exe')).toBe(true);
    expect(readFileSync(p, 'utf8')).toBe('MZ-node');
  });
  it('rejects a sha256 mismatch', async () => {
    const sources = { 'win32-x64': { url: 'u', sha256: sha(Buffer.from('good')) } };
    const dir = mkdtempSync(join(tmpdir(), 'walkthrough-'));
    await expect(ensureNode(dir, 'win32', 'x64', async () => new Response(Buffer.from('bad')), sources)).rejects.toThrow('sha256');
  });
});

describe('withBinOnPath', () => {
  it('uses ";" and the "Path" key on win32', () => {
    const env = withBinOnPath({ Path: 'C:\\a', X: '1' }, 'C:\\bin', 'win32');
    expect(env.Path).toBe('C:\\bin;C:\\a');
    expect(env.X).toBe('1');
  });
  it('on win32 replaces an existing PATH key of any case instead of adding a second one', () => {
    const env = withBinOnPath({ PATH: 'C:\\a' }, 'C:\\bin', 'win32');
    expect(Object.keys(env).filter((k) => k.toLowerCase() === 'path')).toHaveLength(1);
    expect(Object.values(env)).toContain('C:\\bin;C:\\a');
  });
  it('uses ":" and PATH elsewhere', () => {
    expect(withBinOnPath({ PATH: '/a' }, '/bin', 'darwin').PATH).toBe('/bin:/a');
  });
});
