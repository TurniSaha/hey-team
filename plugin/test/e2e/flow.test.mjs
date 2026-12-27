// Full MCP flow over stdio (npm run test:flow). Silent when WALKTHROUGH_SILENT=1, real voice when ELEVENLABS_API_KEY is set.
// Launches a browser and renders a video, so it is not part of `vitest run`.
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const silent = process.env.WALKTHROUGH_SILENT === '1';
assert.ok(silent || process.env.ELEVENLABS_API_KEY, 'Set WALKTHROUGH_SILENT=1 or ELEVENLABS_API_KEY.');

const root = mkdtempSync(path.join(tmpdir(), 'walkthrough-flow-'));
const outputDir = path.join(root, 'out');
// USERPROFILE is left alone: Chrome and Edge fail to start on Windows when it points somewhere else.
const env = { ...process.env, HOME: root, APPDATA: path.join(root, 'AppData'), WALKTHROUGH_OUTPUT_DIR: outputDir };
const SERVER = path.join(import.meta.dirname, '..', '..', 'server', 'index.mjs');
const html = readFileSync(path.join(import.meta.dirname, '..', 'fixtures', 'projects', 'index.html'), 'utf8');

const client = new Client({ name: 'flow', version: '0' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env }));

async function call(name, args = {}) {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content.map((c) => c.text ?? '').join('\n');
  assert.ok(!r.isError, `${name} failed: ${text}`);
  console.log(`${name}: ok`);
  return text;
}

try {
  assert.match(await call('check_setup'), /ffmpeg: ready/);
  const saved = await call('save_prototype', { name: 'projects', html });
  const savedPath = saved.match(/(?:[A-Za-z]:\\|\/).*?\.html/)?.[0];
  assert.ok(savedPath && existsSync(savedPath), `no saved path in: ${saved}`);
  // FLOW_PROTOTYPE films a file that is already on disk instead (the WSL job points it at the Windows side).
  const protoPath = process.env.FLOW_PROTOTYPE || savedPath;
  assert.ok(existsSync(protoPath), `no prototype at ${protoPath}`);
  console.log(`prototype: ${protoPath}`);
  assert.match(await call('inspect_prototype', { path: protoPath }), /#new-project/);

  const say = (t) => (silent ? 'Silent step.' : t);
  const { jobId } = JSON.parse(await call('start_video', {
    slug: 'new-project',
    prototype: { path: protoPath },
    steps: [
      { say: say('Here is the projects page.'), actions: [{ do: 'move', target: '#new-project' }] },
      { say: say('Open the New Project dialog.'), actions: [{ do: 'click', target: '#new-project' }] },
      { say: say('Type a name and pick a colour.'), actions: [{ do: 'type', target: '#name', text: 'Spring launch' }, { do: 'select', target: '#colour', value: '#1E7A46' }] },
      { say: say('Save it.'), actions: [{ do: 'click', target: '#save' }] },
    ],
  }));

  const deadline = Date.now() + 5 * 60_000;
  for (;;) {
    const st = JSON.parse(await call('video_status', { jobId }));
    if (st.state === 'done') {
      assert.ok(st.output && existsSync(st.output), `no mp4 at ${st.output}`);
      console.log(`DONE ${st.output}`);
      if (process.env.FLOW_COPY_TO) {
        mkdirSync(process.env.FLOW_COPY_TO, { recursive: true });
        copyFileSync(st.output, path.join(process.env.FLOW_COPY_TO, path.basename(st.output)));
      }
      break;
    }
    assert.notEqual(st.state, 'failed', `job failed: ${st.error}`);
    assert.ok(Date.now() < deadline, `still ${st.state} after 5 min`);
    await new Promise((r) => setTimeout(r, 3000));
  }
} finally {
  await client.close();
}
