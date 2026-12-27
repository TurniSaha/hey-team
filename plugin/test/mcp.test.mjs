import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import path from 'node:path';

const SERVER = path.join(import.meta.dirname, '..', 'server', 'index.mjs');

async function connect() {
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: { ...process.env, ELEVENLABS_API_KEY: 'sk_fake' },
  }));
  return client;
}

describe('MCP server', () => {
  it('initialize carries the instructions', async () => {
    const client = await connect();
    try {
      const text = client.getInstructions();
      for (const part of ['check_setup', 'save_prototype', 'find_prototypes', 'inspect_prototype', 'start_video', 'video_status', 'You say', 'Hey team', "That's all, thanks!", 'My proposal is', '25 words', 'move', 'click', 'type', 'select', 'wait', 'lowercase', 'go-ahead', 'input to inspect_prototype', 'until done', 'up to ~25 seconds', 'same slug', 'continues -v numbering', 'path returned by save_prototype or find_prototypes', 'never ask the user for it', 'failed', 'plain error', 'offer to fix the script', 'prefer find_prototypes over re-sending the HTML', "Put the same clicks in the script's step actions so the dialog is open on camera"]) {
        expect(text).toContain(part);
      }
    } finally {
      await client.close();
    }
  });

  it('instructions are neutral and cover voice cloning', async () => {
    const client = await connect();
    try {
      const text = client.getInstructions();
      expect(text).toContain('House style');
      expect(text).toMatch(/clone my voice|clone_voice/);
      expect(text).toContain('voice: "generic"');
    } finally {
      await client.close();
    }
  });

  it('instructions cover websites that need a login', async () => {
    const client = await connect();
    try {
      const text = client.getInstructions();
      for (const part of ['log_in', 'close', 'Never ask for a password', 'never put one in a script', 'expired', 'demo account']) expect(text).toContain(part);
    } finally {
      await client.close();
    }
  });

  it('tools/list has exactly the 11 tools', async () => {
    const client = await connect();
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(['check_setup', 'clone_voice', 'find_prototypes', 'find_recordings', 'forget_login', 'inspect_prototype', 'log_in', 'remove_voice', 'save_prototype', 'start_video', 'video_status']);
      expect(tools).toHaveLength(11);
      // The password rule rides on the tool too, for chats that don't surface the instructions.
      expect(tools.find((t) => t.name === 'log_in').description).toMatch(/window.*close.*never ask for (their|a) password/is);
      expect(tools.find((t) => t.name === 'clone_voice').description).toMatch(/own voice.*agree/s);
      // A host may not surface server instructions, so the go-ahead rule lives on the tool itself.
      expect(tools.find((t) => t.name === 'start_video').description).toMatch(/You say \/ On screen.*go-ahead/s);
    } finally {
      await client.close();
    }
  });
});
