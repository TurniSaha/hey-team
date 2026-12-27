import { createHash } from 'node:crypto';
import { access, chmod, mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

// ffmpeg + ffprobe static builds: github.com/eugeneware/ffmpeg-static release b6.0 (ships both for all three
// platforms). sha256 is of the downloaded .gz asset, computed by downloading each once.
const BASE = 'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.0';
const asset = (name, sha256) => ({ url: `${BASE}/${name}.gz`, sha256 });
export const FFMPEG_SOURCES = {
  'darwin-arm64': {
    ffmpeg: asset('ffmpeg-darwin-arm64', '6be74d6f449889c2e87a75873894f8520cad56c08ac76f2a628d85b0519daaca'),
    ffprobe: asset('ffprobe-darwin-arm64', 'a4db76bafdb8529312e138fb55aaf143cad21b6d672e2634c9dd07ae83c6a310'),
  },
  'darwin-x64': {
    ffmpeg: asset('ffmpeg-darwin-x64', 'a12354fce7eb62361473bbe10d53a1893695babd35869ec8e92e5dfea8d0440b'),
    ffprobe: asset('ffprobe-darwin-x64', 'b75d816c5658bd417a2a05e174957963e2f9f85be3eb731b2a04467545a665dc'),
  },
  'win32-x64': {
    ffmpeg: asset('ffmpeg-win32-x64', '450d66226c79405c724e821f291cab0911e934bfa9fa2231adcab587f3e07b50'),
    ffprobe: asset('ffprobe-win32-x64', '3f33adbad509f324e6f72449a5e8428fd655fb2b2eebf1d782c7ef23c44eed6a'),
  },
  // Linux, which is also what WSL reports.
  'linux-x64': {
    ffmpeg: asset('ffmpeg-linux-x64', '17c1ae10b52ac499180679fe6ba77e17642390c4eedb0f1e3b0ac045da55128f'),
    ffprobe: asset('ffprobe-linux-x64', '88ca6818d82a70e87de2bb6166026ad411528c72eda0e4e11ed25d185116ee17'),
  },
  'linux-arm64': {
    ffmpeg: asset('ffmpeg-linux-arm64', '2b708b2d15041d2a192c1db24c7a8a1d24f645a8242dce1c744ff2392b86ada1'),
    ffprobe: asset('ffprobe-linux-arm64', 'dede9087c8ac8dfe48457f1aa33eab560a1c66c91a6a6a540c3bd6cfc5f9abc4'),
  },
};

// Official Node.js v22.23.4 (LTS) from nodejs.org; sha256 from its SHASUMS256.txt. Claude Desktop runs
// extensions inside its own built-in Node, which cannot start child Node processes (its execPath is the
// app binary and run-as-node is disabled), so renders run on this downloaded Node instead.
const NODE = 'https://nodejs.org/dist/v22.23.4';
export const NODE_SOURCES = {
  'darwin-arm64': { url: `${NODE}/node-v22.23.4-darwin-arm64.tar.gz`, sha256: 'c9e1dbc748b33ed2d14f42445191ecaf14c56259c7a9a26d0042c49ec2b66428', entry: 'node-v22.23.4-darwin-arm64/bin/node' },
  'darwin-x64': { url: `${NODE}/node-v22.23.4-darwin-x64.tar.gz`, sha256: 'efcc2b0db6f94bf53eddb038fe2b370277a042bd29e4f19b8f8e23598795b819', entry: 'node-v22.23.4-darwin-x64/bin/node' },
  'win32-x64': { url: `${NODE}/win-x64/node.exe`, sha256: 'dccc52de28d8df2ee22d2062424f8c563070d95d8ad70c54c4bf01d590dec14f' },
  'linux-x64': { url: `${NODE}/node-v22.23.4-linux-x64.tar.gz`, sha256: 'b8492284c76a54baf58d61668dd0e41ee0fc98adabf9503d30f05d08f55b4406', entry: 'node-v22.23.4-linux-x64/bin/node' },
  'linux-arm64': { url: `${NODE}/node-v22.23.4-linux-arm64.tar.gz`, sha256: 'f7a1e486dbc8b286847815b477d4fb5e9fb963ed4489c3e1588853d685f589f9', entry: 'node-v22.23.4-linux-arm64/bin/node' },
};

export async function ensureNode(dataDir, platform, arch, fetchImpl = fetch, sources = NODE_SOURCES) {
  const source = sources[`${platform}-${arch}`];
  if (!source) throw new Error(`Unsupported platform ${platform}-${arch}.`);
  const dir = path.join(dataDir, 'node');
  const out = path.join(dir, platform === 'win32' ? 'node.exe' : 'node');
  if (await exists(out)) return out;
  await mkdir(dir, { recursive: true });
  const data = await fetchVerified(fetchImpl, source);
  const binary = source.entry ? tarEntry(gunzipSync(data), source.entry) : data;
  const tmp = `${out}.part`;
  await writeFile(tmp, binary);
  await chmod(tmp, 0o755);
  await rename(tmp, out);
  return out;
}

/** Return one file's bytes from an uncompressed tar archive. */
function tarEntry(tar, wanted) {
  for (let off = 0; off + 512 <= tar.length; ) {
    const header = tar.subarray(off, off + 512);
    const name = header.toString('utf8', 0, 100).replace(/\0.*$/s, '');
    if (!name) break;
    const prefix = header.toString('utf8', 345, 500).replace(/\0.*$/s, '');
    const size = parseInt(header.toString('utf8', 124, 136).replace(/\0.*$/s, '').trim(), 8) || 0;
    const full = prefix ? `${prefix}/${name}` : name;
    if (full === wanted) return tar.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error(`${wanted} not found in the Node.js download.`);
}

// `launch(channel)` must resolve if that browser starts and reject if not.
export async function pickBrowserChannel(launch) {
  let lastError;
  for (const channel of ['chrome', 'msedge']) {
    try {
      await launch(channel);
      return channel;
    } catch (e) {
      lastError = e;
    }
  }
  throw new Error(`No supported browser found. Install Google Chrome (or Microsoft Edge) and try again. On Linux or WSL it must be installed inside Linux: a browser installed on the Windows side is not seen. (Launch error: ${lastError?.message ?? lastError})`);
}

export async function launchChannel(channel) {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ channel });
  await browser.close();
}

const exists = (p) => access(p).then(() => true, () => false);

async function fetchVerified(fetchImpl, { url, sha256 }) {
  const res = await fetchImpl(url);
  if (!res.ok) throw new Error(`Downloading ${url} failed (HTTP ${res.status}).`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (createHash('sha256').update(buf).digest('hex') !== sha256) {
    throw new Error(`Downloaded file failed its sha256 check: ${url}`);
  }
  return buf;
}

export async function ensureFfmpeg(dataDir, platform, arch, fetchImpl = fetch, sources = FFMPEG_SOURCES) {
  const source = sources[`${platform}-${arch}`];
  if (!source) throw new Error(`Unsupported platform ${platform}-${arch}.`);
  const binDir = path.join(dataDir, 'bin');
  const exe = platform === 'win32' ? '.exe' : '';
  const out = { ffmpeg: path.join(binDir, `ffmpeg${exe}`), ffprobe: path.join(binDir, `ffprobe${exe}`), binDir };
  await mkdir(binDir, { recursive: true });
  for (const name of ['ffmpeg', 'ffprobe']) {
    if (await exists(out[name])) continue;
    const data = gunzipSync(await fetchVerified(fetchImpl, source[name]));
    const tmp = `${out[name]}.part`;
    await writeFile(tmp, data);
    await chmod(tmp, 0o755);
    await rename(tmp, out[name]);
  }
  return out;
}

export function withBinOnPath(env, binDir, platform) {
  const sep = platform === 'win32' ? ';' : ':';
  // Windows env names are case-insensitive: reuse whatever case the host used so there is exactly one.
  const key = platform === 'win32' ? Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'Path' : 'PATH';
  return { ...env, [key]: [binDir, env[key]].filter(Boolean).join(sep) };
}
