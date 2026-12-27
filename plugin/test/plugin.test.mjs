import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const EXT = path.join(import.meta.dirname, '..');
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const plugin = readJson(path.join(EXT, '.claude-plugin', 'plugin.json'));
const marketplace = readJson(path.join(EXT, '..', '.claude-plugin', 'marketplace.json'));
const pkg = readJson(path.join(EXT, 'package.json'));

const refs = (value) => [...JSON.stringify(value).matchAll(/\$\{user_config\.([A-Za-z0-9_]+)\}/g)].map((m) => m[1]);

describe('Claude Code terminal plugin', () => {
  it('marketplace and plugin use the agreed names and point at this folder', () => {
    expect(marketplace.name).toBe('walkthrough-videos');
    expect(marketplace.plugins).toHaveLength(1);
    expect(marketplace.plugins[0]).toMatchObject({ name: 'walkthrough-videos', source: './plugin' });
    expect(plugin.name).toBe('walkthrough-videos');
    expect(plugin.version).toBe(pkg.version);
  });

  it('declares exactly the four settings with the agreed shape', () => {
    expect(Object.keys(plugin.userConfig).sort()).toEqual(['elevenlabs_api_key', 'output_dir', 'speed', 'voice_id']);
    expect(plugin.userConfig.elevenlabs_api_key).toMatchObject({ type: 'string', sensitive: true, required: true });
    expect(plugin.userConfig.speed).toMatchObject({ type: 'number', default: 1.35, min: 0.5, max: 2 });
    expect(plugin.userConfig.output_dir).toMatchObject({ type: 'directory' });
    expect(plugin.userConfig.output_dir.required).not.toBe(true);
    expect(plugin.userConfig.voice_id.required).not.toBe(true);
  });

  it('references only declared userConfig keys anywhere in the manifest', () => {
    const used = refs(plugin);
    expect(used.length).toBeGreaterThan(0);
    for (const key of used) expect(Object.keys(plugin.userConfig)).toContain(key);
  });

  it('runs the committed server with exactly the key, voice, speed and output folder env', () => {
    const servers = Object.values(plugin.mcpServers);
    expect(servers).toHaveLength(1);
    const [server] = servers;
    expect(server.command).toBe('node');
    expect(server.args).toEqual(['${CLAUDE_PLUGIN_ROOT}/server/index.mjs']);
    expect(fs.existsSync(path.join(EXT, 'server', 'index.mjs'))).toBe(true);
    expect(server.env).toEqual({
      ELEVENLABS_API_KEY: '${user_config.elevenlabs_api_key}',
      WALKTHROUGH_VOICE_ID: '${user_config.voice_id}',
      WALKTHROUGH_SPEED: '${user_config.speed}',
      WALKTHROUGH_OUTPUT_DIR: '${user_config.output_dir}',
    });
    // The server's data folder comes from resolvePaths, never the plugin's.
    expect(JSON.stringify(plugin.mcpServers)).not.toContain('CLAUDE_PLUGIN_DATA');
  });

  it('Node-missing hint is one quoted echo that sh, Git Bash and Windows PowerShell 5.1 all parse', () => {
    const hooks = plugin.hooks.SessionStart.flatMap((h) => h.hooks);
    expect(hooks).toHaveLength(1);
    const { command, args, shell } = hooks[0];
    expect(args).toBeUndefined();
    expect(shell).toBeUndefined();
    // A single single-quoted string: no ||, &&, redirects, $, or a second quote anywhere inside.
    expect(command).toMatch(/^echo '[^'$`|&<>;]+'$/);
    expect(command).toContain('install Node 22 (LTS) from nodejs.org');
  });

  it('has no top-level bin/ folder', () => {
    expect(fs.existsSync(path.join(EXT, 'bin'))).toBe(false);
  });

  it('dependencies can be installed by Claude Code from the lockfile (registry-pinned, no overrides)', () => {
    const lock = readJson(path.join(EXT, 'package-lock.json'));
    expect([2, 3]).toContain(lock.lockfileVersion);
    expect(pkg.overrides).toBeUndefined();
    expect(lock.packages[''].dependencies).toEqual(pkg.dependencies);
    for (const [name, entry] of Object.entries(lock.packages)) {
      if (!name || entry.link) continue;
      expect(entry.resolved, name).toMatch(/^https:\/\/registry\.npmjs\.org\//);
    }
  });
});
