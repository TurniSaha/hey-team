import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import os from 'node:os';
import { z } from 'zod';
import { readSettings, resolvePaths } from './settings.mjs';
import { ActionSchema, ScriptSchema } from './script.mjs';
import { startVideo, videoStatusWait, redact } from './render.mjs';
import { findPrototypes, findFiles, searchHomes, RECORDING_EXTENSIONS, savePrototype, resolvePrototype, inspectPrototype } from './prototype.mjs';
import { resolveVoice } from './voice.mjs';
import { loginFile, withLogin, forgetLogin, openLoginWindow, isLoginOpen } from './login.mjs';
import { cloneVoice, removeVoice } from './clone.mjs';
import { buildSetupReport } from './setup-report.mjs';
import { ensureFfmpeg, ensureNode, launchChannel, pickBrowserChannel } from './runtime.mjs';

const INSTRUCTIONS = `You turn a UI prototype into a narrated walkthrough video in the user's own voice (or a generic one).

Workflow
1. Run check_setup once per chat.
   If it shows the generic voice, offer once to clone the user's own voice: find_recordings (a voice memo must first be shared or saved to Downloads), confirm the recording is their own voice and they agree to it being cloned, then clone_voice. They may skip and use the generic voice.
2. Get the prototype without asking for file paths. If HTML is in the chat (an attachment or an artifact), call save_prototype with it. Otherwise call find_prototypes with the words the user used. If they gave a URL, use it: live websites (a staging site, a public page) work like prototypes. For very large HTML files prefer find_prototypes over re-sending the HTML through save_prototype. Set the script's prototype.path to the path returned by save_prototype or find_prototypes; never ask the user for it.
3. Run inspect_prototype. "before" is an input to inspect_prototype: actions (e.g. clicks) it performs before listing the elements, so you can open a dialog or popup and see its controls. Put the same clicks in the script's step actions so the dialog is open on camera.
4. Write the script and show it as a "You say / On screen" table. Start only after the user says go: never call start_video before their go-ahead.
5. Call start_video, then call video_status repeatedly until done (each call waits up to ~25 seconds). When it is done, give the user the file path.
6. If video_status says failed, tell the user the plain error and offer to fix the script.
7. For a re-render or V2, reuse the same slug: unchanged narration stays cached and the output continues -v numbering.
8. Websites that need a login: if inspect_prototype shows a login page, call log_in with the website's URL. A browser window opens; ask the user to log in there themselves (SSO is fine), then close that window and tell you when they're done. Then inspect again: later inspections and videos of that site start signed in. Never ask for a password and never put one in a script. If inspect shows the login page again later, the login expired: call log_in again. forget_login deletes a saved login.
   Everything on screen ends up in the video, so suggest a demo account or test data rather than real customer records.
9. If the user asks for the generic voice for one video, set the script's optional voice to "generic" (voice: "generic"). Otherwise leave it out and their own cloned voice is used when they have one.

Script JSON for start_video
- slug: lowercase letters, digits and dashes, e.g. "new-folder-flow".
- prototype: { path } or { url }, exactly one.
- steps: a list of { say, actions }. "say" is the narration; "actions" is what happens on screen while it plays.
- Action kinds: move, click, type, select, wait. move and click need a target; type needs target and text; select needs target and value; wait needs ms (at most 5000).
- Every target is a selector copied exactly from the inspect_prototype output. Never invent selectors.

House style (unless the user asks for something else)
- Open with "Hey team" plus the topic.
- Walk every state, including error and success popups.
- Say "My proposal is..." for design choices.
- Flag open questions near the end.
- Finish with "That's all, thanks!"
- One conversational sentence per step, at most 25 words.
- Spell acronyms the way they are spoken.`;

const server = new McpServer({ name: 'walkthrough-videos', version: '0.1.0' }, { instructions: INSTRUCTIONS });

const text = (t) => ({ content: [{ type: 'text', text: t }] });
const dataDir = () => resolvePaths(process.env, process.platform).dataDir;
const loginNotOpen = (url) => {
  if (isLoginOpen(loginFile(dataDir(), url))) throw new Error('The login window for this website is still open. Ask the user to finish logging in there and close the window, then try again.');
};

server.registerTool(
  'check_setup',
  { description: 'Check that the walkthrough videos plugin is ready: voice, ElevenLabs key, browser and ffmpeg.' },
  async () => {
    const { ok, text: report } = await buildSetupReport(process.env, process.platform, process.arch, {
      pickBrowser: () => pickBrowserChannel(launchChannel),
      ensureFfmpeg,
      ensureNode,
    });
    return { ...(ok ? {} : { isError: true }), ...text(report) };
  },
);

server.registerTool(
  'find_prototypes',
  {
    description: 'Find prototype .html files in Downloads, Desktop and Documents whose file name contains every word of the query, newest first. Empty query lists the newest.',
    inputSchema: { query: z.string() },
  },
  async ({ query }) => {
    const found = findPrototypes(query, searchHomes(os.homedir()));
    return text(found.length ? found.map((f) => `${f.path} | ${new Date(f.modified).toISOString()}`).join('\n') : 'No matching .html files found.');
  },
);

server.registerTool(
  'find_recordings',
  {
    description: 'Find audio and video recordings (m4a, mp3, wav, mp4, mov and similar) in Downloads, Desktop and Documents whose file name contains every word of the query, newest first. Empty query lists the newest. Use it to locate a recording of the user talking for clone_voice. A voice memo must be shared or saved to Downloads first; the Voice Memos app library is not searched.',
    inputSchema: { query: z.string() },
  },
  async ({ query }) => {
    const found = findFiles(query, searchHomes(os.homedir()), RECORDING_EXTENSIONS);
    return text(found.length ? found.map((f) => `${f.path} | ${new Date(f.modified).toISOString()}`).join('\n') : 'No matching recordings found.');
  },
);

server.registerTool(
  'clone_voice',
  {
    description: "Clone the user's own voice from a recording so future videos are narrated in it. Only call this after the person has said, in this chat, that the recording is their own voice and they agree to it being cloned on the ElevenLabs account this plugin is set up with; pass consent: true only then. Never clone a colleague's voice. Needs at least 30 seconds of speech; uses the first 3 minutes (optionally trimmed with start and end in seconds).",
    inputSchema: {
      path: z.string(),
      name: z.string(),
      consent: z.boolean(),
      start: z.number().nonnegative().optional(),
      end: z.number().nonnegative().optional(),
    },
  },
  async ({ path, name, consent, start, end }) => {
    try {
      const settings = readSettings(process.env, process.platform);
      const { ffmpeg } = await ensureFfmpeg(settings.dataDir, process.platform, process.arch);
      const r = await cloneVoice({ apiKey: settings.apiKey, dataDir: settings.dataDir, ffmpeg, file: path, name, start, end, consent });
      return text(`Your voice is ready${r.name ? ` as "${r.name}"` : ''}. Future videos will use it.${r.replaced ? ' It replaced your earlier cloned voice.' : ''}`);
    } catch (e) {
      return { isError: true, ...text(redact(e.message, process.env.ELEVENLABS_API_KEY)) };
    }
  },
);

server.registerTool(
  'remove_voice',
  {
    description: "Remove the user's cloned voice so videos use the generic voice again.",
    inputSchema: {},
  },
  async () => {
    try {
      const settings = readSettings(process.env, process.platform);
      const r = await removeVoice({ apiKey: settings.apiKey, dataDir: settings.dataDir });
      if (!r.removed) return text('No cloned voice was set, so videos already use the generic voice.');
      return text(`Your cloned voice is removed. Videos now use the generic voice.`);
    } catch (e) {
      return { isError: true, ...text(redact(e.message, process.env.ELEVENLABS_API_KEY)) };
    }
  },
);

server.registerTool(
  'save_prototype',
  {
    description: 'Save prototype HTML (attached by the user or built as an artifact) so it can be inspected and filmed. Returns the saved path.',
    inputSchema: { name: z.string(), html: z.string() },
  },
  async ({ name, html }) => {
    try {
      return text(savePrototype(resolvePaths(process.env, process.platform).dataDir, name, html));
    } catch (e) {
      return { isError: true, ...text(e.message) };
    }
  },
);

server.registerTool(
  'inspect_prototype',
  {
    description: 'Open a prototype (file path or http(s) url), optionally run "before" actions first, and list the visible controls as "selector | role | name" plus a screenshot.',
    inputSchema: { path: z.string().optional(), url: z.string().optional(), before: z.array(ActionSchema).optional() },
  },
  async ({ path, url, before = [] }) => {
    try {
      const proto = withLogin(resolvePrototype({ path, url }), dataDir());
      if (url) loginNotOpen(url);
      const channel = await pickBrowserChannel(launchChannel);
      const { elements, png } = await inspectPrototype(proto, before, channel);
      return {
        content: [
          { type: 'text', text: elements.map((e) => `${e.selector} | ${e.role} | ${e.name}${e.options === undefined ? '' : ` | options: ${e.options}`}`).join('\n') },
          { type: 'image', data: png.toString('base64'), mimeType: 'image/png' },
        ],
      };
    } catch (e) {
      return { isError: true, ...text(e.message) };
    }
  },
);

server.registerTool(
  'log_in',
  {
    description: 'Open a browser window at a website so the user can log in there themselves (SSO is fine). Returns at once. Tell them to log in in that window, then close it and tell you when they are done; when the window closes, the login is saved on this computer and inspect_prototype and start_video use it for that site. Never ask for their password and never put one in a script.',
    inputSchema: { url: z.string() },
  },
  async ({ url }) => {
    try {
      const file = loginFile(dataDir(), resolvePrototype({ url }).url);
      const channel = await pickBrowserChannel(launchChannel);
      await openLoginWindow(url, file, channel);
      return text(`A browser window is open at ${url}. Ask the user to log in there, then close the window and tell you when they're done.`);
    } catch (e) {
      return { isError: true, ...text(e.message) };
    }
  },
);

server.registerTool(
  'forget_login',
  {
    description: 'Delete the saved login for a website (from log_in), so videos of it start signed out.',
    inputSchema: { url: z.string() },
  },
  async ({ url }) => {
    try {
      return text(forgetLogin(dataDir(), url) ? `Deleted the saved login for ${new URL(url).host}.` : `There was no saved login for ${new URL(url).host}.`);
    } catch (e) {
      return { isError: true, ...text(e.message) };
    }
  },
);

server.registerTool(
  'start_video',
  {
    description: 'Only call this after showing the user the script as a "You say / On screen" table and getting their go-ahead (e.g. "go"). Start making the narrated walkthrough video from a script (slug, prototype path or url, steps of say + actions). Returns a jobId at once; the video renders in the background. Then call video_status repeatedly until done (each call waits up to ~25 seconds).',
    inputSchema: ScriptSchema.shape,
  },
  async (script) => {
    try {
      const settings = readSettings(process.env, process.platform);
      if (script.prototype?.url) loginNotOpen(script.prototype.url);
      const voiceId = resolveVoice(settings.dataDir, process.env, script.voice).voiceId;
      const { binDir } = await ensureFfmpeg(settings.dataDir, process.platform, process.arch);
      const nodePath = await ensureNode(settings.dataDir, process.platform, process.arch);
      const channel = await pickBrowserChannel(launchChannel);
      return text(JSON.stringify(startVideo({ ...settings, voiceId }, script, { channel, binDir, nodePath })));
    } catch (e) {
      return { isError: true, ...text(redact(e.message, process.env.ELEVENLABS_API_KEY)) };
    }
  },
);

server.registerTool(
  'video_status',
  {
    description: 'Check a video job started by start_video. Waits up to ~25 seconds and returns early when the state or step changes: state (voicing, recording, exporting, done, failed), current step, elapsed seconds, and the output path or a plain-English error.',
    inputSchema: { jobId: z.string() },
  },
  async ({ jobId }) => {
    try {
      return text(JSON.stringify(await videoStatusWait(dataDir(), jobId)));
    } catch (e) {
      return { isError: true, ...text(e.message) };
    }
  },
);

await server.connect(new StdioServerTransport());
