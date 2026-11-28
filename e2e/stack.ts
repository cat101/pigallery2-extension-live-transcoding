import {execFileSync} from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

export const IMAGE = process.env['PIGALLERY2_IMAGE'] || 'bpatrik/pigallery2:3.8.0';
export const PORT = process.env['E2E_PORT'] || '8099';
export const BASE_URL = `http://localhost:${PORT}`;
export const EXT_API = '/pgapi/extension/pigallery2-extension-live-transcoding';
const RUN = path.join(__dirname, 'run');
const COMPOSE = ['compose', '-f', path.join(__dirname, 'docker-compose.yml')];

// What a PiGallery2 without ui.addScript needs in Settings → Server → Custom HTML head (see the README).
// With ui.addScript the script is loaded twice and runs once.
const LOADER = "(function () { var s = document.createElement('script');" +
  " s.src = 'pgapi/extension/pigallery2-extension-live-transcoding/client.js'; document.head.appendChild(s); })();";

const config = (enabled: boolean) => ({
  Server: {Log: {level: 'debug'}, customHTMLHead: LOADER},
  Users: {authenticationRequired: false},
  Database: {type: 'sqlite', dbFolder: '/app/data/db'},
  Media: {folder: '/app/data/images', tempFolder: '/app/data/tmp'},
  // One schedule that never fires. The default chain ends in Video Converting,
  // which would pre-convert the videos: the browser would then play them and
  // the extension would never be reached, so every test would pass on nothing.
  Jobs: {
    scheduled: [{
      name: 'Indexing', jobName: 'Indexing', config: {indexChangesOnly: false}, allowParallelRun: false,
      trigger: {type: 'never', periodicity: 7, atTime: 0}
    }]
  },
  Extensions: {enabled: true, folder: '/app/data/config/extensions', extensions: {'live-transcoding': {enabled}}},
});

const docker = (args: string[]) => execFileSync('docker', args, {
  encoding: 'utf8', env: {...process.env, PIGALLERY2_IMAGE: IMAGE, E2E_PORT: PORT}
});

/** (Re)starts PiGallery2 with the extension enabled or disabled, and waits until it serves. */
export async function startStack(enabled: boolean): Promise<void> {
  fs.mkdirSync(path.join(RUN, 'config'), {recursive: true});
  fs.writeFileSync(path.join(RUN, 'config', 'config.json'), JSON.stringify(config(enabled), null, 2));
  docker([...COMPOSE, 'up', '-d', '--force-recreate']);
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    try {
      const home = await fetch(BASE_URL + '/');
      const ext = await fetch(BASE_URL + EXT_API + '/client.js');
      if (home.ok && ext.ok === enabled) {
        return;
      }
    } catch {
      // not listening yet
    }
    await new Promise(r => setTimeout(r, 1000));
  }
  throw new Error('PiGallery2 did not come up in time:\n' + serverLog());
}

export function stopStack(): void {
  docker([...COMPOSE, 'down']);
}

/** the server's log since an ISO time (stdout and stderr: the app logs warnings and errors to stderr) */
export function serverLog(sinceIso?: string): string {
  return execFileSync('docker', [...COMPOSE, 'logs', '--no-color', ...(sinceIso ? ['--since', sinceIso] : [])],
    {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: {...process.env, PIGALLERY2_IMAGE: IMAGE, E2E_PORT: PORT}});
}

export function clearCache(): void {
  fs.rmSync(path.join(RUN, 'tmp'), {recursive: true, force: true});
  fs.mkdirSync(path.join(RUN, 'tmp'), {recursive: true});
}
