// Real render (npm run e2e): needs ELEVENLABS_API_KEY and spends a few credits. Films the projects fixture.
// 1) renders new-project-v1.mp4 and checks it with ffprobe; 2) renders again → -v2 with zero ElevenLabs
// requests (every clip a cache hit); 3) a stale selector fails the job with "Step N: couldn't find".
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readSettings } from '../server/settings.mjs';
import { resolveVoice } from '../server/voice.mjs';
import { ensureFfmpeg, launchChannel, pickBrowserChannel, ensureNode } from '../server/runtime.mjs';
import { readJob, startVideo, videoStatus } from '../server/render.mjs';

assert.ok(process.env.ELEVENLABS_API_KEY, 'Set ELEVENLABS_API_KEY.');
process.env.WALKTHROUGH_OUTPUT_DIR = mkdtempSync(path.join(tmpdir(), 'walkthrough-e2e-'));

const settings = readSettings(process.env, process.platform);
settings.voiceId = resolveVoice(settings.dataDir, process.env, 'generic').voiceId;
const { ffprobe, binDir } = await ensureFfmpeg(settings.dataDir, process.platform, process.arch);
const channel = await pickBrowserChannel(launchChannel);
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'projects', 'index.html');

const say = {
  intro: "Hey team, here's a quick one on adding a new project.",
  open: 'Clicking New Project opens a small form. Pretty simple.',
  fill: 'I add a name, pick a colour, and type a short description.',
  save: 'Then I hit Save, and the new project shows up first on the page.',
  outro: "That's all, thanks!",
};
const script = (openTarget = '#new-project') => ({
  slug: 'new-project',
  prototype: { path: FIXTURE },
  steps: [
    { say: say.intro, actions: [{ do: 'move', target: '#new-project' }] },
    { say: say.open, actions: [{ do: 'click', target: openTarget }] },
    {
      say: say.fill,
      actions: [
        { do: 'type', target: '#name', text: 'Spring launch' },
        { do: 'select', target: '#colour', value: '#1E7A46' },
        { do: 'type', target: '#desc', text: 'Everything for the March release.' },
      ],
    },
    { say: say.save, actions: [{ do: 'click', target: '#save' }, { do: 'move', target: '#grid > .card:first-child' }] },
    { say: say.outro, actions: [] },
  ],
});

async function render(s) {
  const started = Date.now();
  const nodePath = await ensureNode(settings.dataDir, process.platform, process.arch);
  const { jobId } = startVideo(settings, s, { channel, binDir, nodePath });
  let recordingAt;
  for (;;) {
    const st = videoStatus(settings.dataDir, jobId);
    if (st.state === 'recording' && !recordingAt) recordingAt = Date.now();
    if (st.state === 'done' || st.state === 'failed') {
      const log = readFileSync(path.join(settings.dataDir, 'jobs', `${jobId}.log`), 'utf8');
      const job = readJob(settings.dataDir, jobId);
      console.log(`job ${jobId}: ${st.state} in ${((Date.now() - started) / 1000).toFixed(1)} s`, st.output ?? st.error);
      return { ...st, job, log, recordingToEndS: recordingAt ? (Date.now() - recordingAt) / 1000 : undefined };
    }
    if (Date.now() - started > 10 * 60_000) throw new Error(`job ${jobId} still ${st.state} after 10 min`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

function probe(file) {
  const out = JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-show_entries', 'stream=codec_type,width,height:format=duration', '-of', 'json', file], { encoding: 'utf8' }));
  const video = out.streams.find((s) => s.codec_type === 'video');
  return { width: video.width, height: video.height, seconds: Number(out.format.duration), audio: out.streams.some((s) => s.codec_type === 'audio') };
}

const noKey = (r) => assert.ok(![JSON.stringify(r.job), r.log].some((t) => t.includes(settings.apiKey)), 'key leaked into job file or log');

// 1) first render
const v1 = await render(script());
assert.equal(v1.state, 'done', v1.error);
noKey(v1);
assert.equal(path.basename(v1.output), 'new-project-v1.mp4');
assert.ok(existsSync(v1.output.replace(/\.mp4$/, '.srt')), 'srt copied next to the mp4');
for (const line of readFileSync(v1.output.replace(/\.mp4$/, '.srt'), 'utf8').split('\n').filter((l) => l.includes(' --> '))) assert.match(line, /^\d\d:\d\d:\d\d,\d{3} --> \d\d:\d\d:\d\d,\d{3}$/);
const p1 = probe(v1.output);
console.log('ffprobe v1:', p1);
assert.equal(p1.width, 1920);
assert.equal(p1.height, 1080);
assert.ok(p1.seconds >= 15 && p1.seconds <= 30, `duration ${p1.seconds}s not in 15-30 s`);
assert.ok(p1.audio, 'no audio stream');

// 2) unchanged re-render: -v2, every clip from cache, so the engine (and fetch) was never called
const v2 = await render(script());
assert.equal(v2.state, 'done', v2.error);
noKey(v2);
assert.equal(path.basename(v2.output), 'new-project-v2.mp4');
const cached = v2.log.match(/▸ s\d+ \(cached\)/g) ?? [];
console.log(`v2 clip cache: ${cached.length} cached, ${(v2.log.match(/\(generating/g) ?? []).length} generated`);
assert.equal(cached.length, 5);
assert.ok(!v2.log.includes('(generating'), 'v2 called ElevenLabs');

// 3) stale selector: the prototype "changed" and the New Project button's id is gone
const stale = await render(script('#new-project-gone'));
noKey(stale);
assert.equal(stale.state, 'failed');
assert.equal(stale.error, 'Step 2: couldn\'t find "#new-project-gone"');
console.log(`stale selector: failed ${stale.recordingToEndS?.toFixed(1)} s after recording started`);

console.log(`\nE2E PASS. Videos in ${settings.outputDir}`);
