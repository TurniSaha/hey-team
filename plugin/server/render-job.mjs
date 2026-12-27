// Detached child started by start_video: `node render-job.mjs <jobId>`. Runs from PROJECT_DIR because Argo
// resolves demos/, videos/ and its .argo/ cache against the working directory.
import { defineConfig, runPipeline } from '@argo-video/cli';
import { readSettings } from './settings.mjs';
import { ensureFfmpeg } from './runtime.mjs';
import { PROJECT_DIR, runJob } from './render.mjs';

process.chdir(PROJECT_DIR);
const settings = readSettings(process.env, process.platform);
const { ffmpeg } = await ensureFfmpeg(settings.dataDir, process.platform, process.arch);
await runJob({
  settings,
  id: process.argv[2],
  channel: process.env.WALKTHROUGH_CHANNEL,
  ffmpeg,
  pipeline: (slug, config) => runPipeline(slug, defineConfig(config)),
});
