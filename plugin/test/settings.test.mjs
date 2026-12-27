import { describe, it, expect } from 'vitest';
import { readSettings } from '../server/settings.mjs';

const base = { ELEVENLABS_API_KEY: 'k', HOME: '/Users/x' };

describe('readSettings', () => {
  it('has no voice fields', () => {
    const s = readSettings(base, 'darwin');
    expect(s).not.toHaveProperty('voiceId');
  });
  it('missing key throws "ElevenLabs API key"', () => {
    expect(() => readSettings({ ...base, ELEVENLABS_API_KEY: '' }, 'darwin')).toThrow('ElevenLabs API key');
  });
  it('HEY_TEAM_SILENT=1 needs no API key and sets silent', () => {
    const s = readSettings({ ...base, ELEVENLABS_API_KEY: '', HEY_TEAM_SILENT: '1' }, 'darwin');
    expect(s.silent).toBe(true);
    expect(readSettings(base, 'darwin').silent).toBe(false);
  });
  it('speed defaults to 1.35', () => {
    expect(readSettings(base, 'darwin').speed).toBe(1.35);
    expect(readSettings({ ...base, HEY_TEAM_SPEED: '1.2' }, 'darwin').speed).toBe(1.2);
  });
  it('dataDir is ~/Library/Application Support/Hey Team on darwin and %USERPROFILE%\\.hey-team on win32', () => {
    expect(readSettings(base, 'darwin').dataDir).toBe('/Users/x/Library/Application Support/Hey Team');
    // Never under AppData: Store-installed Claude redirects AppData writes into its package, which the render child can't see.
    const w = readSettings({ ...base, HOME: undefined, APPDATA: 'C:\\Users\\x\\AppData\\Roaming', USERPROFILE: 'C:\\Users\\x' }, 'win32');
    expect(w.dataDir).toBe('C:\\Users\\x\\.hey-team');
  });
  it('on linux (and so WSL) dataDir is ~/.hey-team and videos go to ~/Documents/Walkthrough Videos', () => {
    const l = readSettings({ ...base, HOME: '/home/dev' }, 'linux');
    expect(l.dataDir).toBe('/home/dev/.hey-team');
    expect(l.outputDir).toBe('/home/dev/Documents/Walkthrough Videos');
  });
  it('expands a literal ${HOME} in outputDir', () => {
    expect(readSettings({ ...base, HEY_TEAM_OUTPUT_DIR: '${HOME}/Documents/Walkthrough Videos' }, 'darwin').outputDir)
      .toBe('/Users/x/Documents/Walkthrough Videos');
  });

  it('outputDir comes from env, else Documents/Walkthrough Videos', () => {
    expect(readSettings({ ...base, HEY_TEAM_OUTPUT_DIR: '/out' }, 'darwin').outputDir).toBe('/out');
    expect(readSettings(base, 'darwin').outputDir).toBe('/Users/x/Documents/Walkthrough Videos');
  });
});
