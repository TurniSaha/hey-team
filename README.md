# Walkthrough Videos

A Claude Code plugin that turns a UI prototype or a website into a narrated walkthrough video. The narration can be an AI voice or a clone of your own.

![A demo prototype being filmed: the cursor opens a dialog, fills it in and saves](docs/demo.gif)

You ask for a video in plain words:

> Make a walkthrough video of my prototype at ~/Desktop/checkout.html

Claude opens the page, finds the real controls on it, and writes a script. It shows you that script as a "You say / On screen" table. Once you say go, it films the page and saves an MP4 with captions.

When the design changes, ask for a new version. Only the lines that changed are voiced again.

## What you need

- [Claude Code](https://code.claude.com)
- Node.js 20 or newer (22 recommended)
- Google Chrome or Microsoft Edge
- Your own [ElevenLabs](https://elevenlabs.io) API key

| ElevenLabs plan | What works |
| --- | --- |
| Paid, with instant voice cloning | Everything |
| Free | You need to set a voice ID of a voice you own (see Settings). ElevenLabs does not let free plans use its library voices through the API, and the built-in voice is one of them. |

ElevenLabs charges your account for the narration. Claude Code usage is billed as usual.

It runs on macOS, Windows, Linux and WSL. In WSL, Node.js and Chrome have to be installed inside WSL.

## Install

In a terminal:

```
claude plugin marketplace add TurniSaha/walkthrough-videos
claude plugin install walkthrough-videos@walkthrough-videos
```

Then start Claude Code and enter your key:

```
/plugin configure walkthrough-videos@walkthrough-videos
```

Don't paste the key into the chat. Restart Claude Code, then say "check my walkthrough video setup". The first check downloads ffmpeg and a copy of Node.js, so give it a minute.

## Settings

| Setting | What it does |
| --- | --- |
| ElevenLabs API key | Required. Without it Claude Code does not start the plugin's tools. |
| Voice ID | Optional. Any ElevenLabs voice your account can use. Empty means the built-in voice. |
| Narration speed | 1.35 by default. |
| Output folder | `Documents/Walkthrough Videos` by default. |

## Use your own voice

Record about a minute of yourself talking and save it in Downloads, Desktop or Documents. Then say "clone my voice". Claude asks you to confirm that the recording is you and that you agree to the clone. Please don't clone anyone else.

The clone is stored in your ElevenLabs account. "Remove my voice" deletes it.

## Film a website that needs a login

Give Claude the URL. If it hits a login page, it opens a browser window. Log in there yourself and close the window. Claude never asks for your password.

Everything on screen ends up in the video, so use a demo account or test data.

## Where your data goes

- Narration text goes to ElevenLabs. So does your voice recording, if you clone your voice.
- Claude sees the script, the list of controls on the page and a screenshot of it.
- Filming and video export happen on your computer.
- Saved logins are session cookies in a file only your user account can read. Treat them like a password. "Forget the login for example.com" deletes one.
- The plugin has no server of its own and no analytics.

Its files live in `~/Library/Application Support/Walkthrough Videos` on macOS and `~/.walkthrough-videos` elsewhere.

## How it works

The plugin is an [MCP](https://modelcontextprotocol.io) server that runs on your computer. Claude Code starts it for you, so there is nothing to host. It gives Claude 11 tools, such as `inspect_prototype` and `start_video`.

1. `inspect_prototype` opens the page in a real browser and lists each visible control with a selector that was tested against that page. Claude can only use selectors from this list.
2. The script is plain JSON: what to say, and what to do on screen (move, click, type, select, wait).
3. The plugin turns the script into a [Playwright](https://playwright.dev) recording for [Argo](https://github.com/shreyaskarnik/argo), which paces each step to the length of its narration.
4. ElevenLabs voices each line, and the clips are cached.
5. A separate process renders the video, so closing the chat doesn't stop it.

If a control has disappeared since the script was written, the job stops and names the step.

## Known limits

- One video at a time.
- Controls inside iframes are not listed.
- At most 60 words of narration per step.
- `check_setup` says whether a key is set, not whether ElevenLabs accepts it. A wrong key shows up when you start a video.

## Where things are

| Path | What it is |
| --- | --- |
| `.claude-plugin/marketplace.json` | Makes this repo installable with `claude plugin marketplace add` |
| `plugin/.claude-plugin/plugin.json` | The settings people fill in, and the `mcpServers` entry that starts the server |
| `plugin/server/index.mjs` | The MCP server: its tools and the instructions Claude follows |
| `plugin/server/render.mjs`, `script.mjs` | Script to video |
| `plugin/server/clone.mjs`, `voice.mjs` | Voices |
| `plugin/server/login.mjs` | Saved website logins |

## Development

```
cd plugin
npm ci
npx playwright install chromium
npm test
WALKTHROUGH_SILENT=1 npm run test:flow   # full run without narration, no key needed
ELEVENLABS_API_KEY=... npm run e2e       # real narration, spends a few credits
```

To try a local copy in Claude Code: `claude --plugin-dir ./plugin`

## License

[MIT](LICENSE). ffmpeg and Node.js are downloaded from their own release pages on first use and keep their own licenses.
