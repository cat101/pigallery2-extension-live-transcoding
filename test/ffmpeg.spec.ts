import {expect} from 'chai';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {FFmpeg, resolveFFmpegPaths} from '../src/ffmpeg';

describe('FFmpeg', () => {
  const TMP = path.join(__dirname, 'tmp-ffmpeg');
  let env: Record<string, string | undefined>;

  beforeEach(() => {
    env = {FFMPEG_PATH: process.env['FFMPEG_PATH'], FFPROBE_PATH: process.env['FFPROBE_PATH']};
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
    fs.rmSync(TMP, {recursive: true, force: true});
  });

  it('should prefer the app\'s ffmpeg-static / ffprobe-static packages', () => {
    // a fake app root holding the two optional packages
    for (const [pkg, main] of [['ffmpeg-static', 'module.exports = "/app/ffmpeg";'],
      ['ffprobe-static', 'module.exports = {path: "/app/ffprobe"};']]) {
      fs.mkdirSync(path.join(TMP, 'node_modules', pkg), {recursive: true});
      fs.writeFileSync(path.join(TMP, 'node_modules', pkg, 'index.js'), main);
    }
    process.env['FFMPEG_PATH'] = '/env/ffmpeg';
    expect(resolveFFmpegPaths(TMP)).to.deep.equal({ffmpeg: '/app/ffmpeg', ffprobe: '/app/ffprobe'});
  });

  it('should fall back to FFMPEG_PATH / FFPROBE_PATH, then the PATH', () => {
    // an app root without the packages (another folder: require caches what it resolved)
    const root = path.join(TMP, 'bare');
    fs.mkdirSync(root, {recursive: true});
    process.env['FFMPEG_PATH'] = '/env/ffmpeg';
    delete process.env['FFPROBE_PATH'];
    expect(resolveFFmpegPaths(root)).to.deep.equal({ffmpeg: '/env/ffmpeg', ffprobe: 'ffprobe'});
  });

  it('should reject with the end of stderr when ffmpeg fails', async () => {
    const err = await new FFmpeg({ffmpeg: process.execPath, ffprobe: process.execPath})
      .run(['-e', 'process.stderr.write("line1\\nboom\\n"); process.exit(3)']).catch((e: Error) => e);
    expect(err).to.be.instanceOf(Error);
    expect((err as Error).message).to.contain('exited with code 3').and.to.contain('boom');
  });

  it('should kill ffmpeg when the signal aborts', async () => {
    const abort = new AbortController();
    const started = Date.now();
    const run = new FFmpeg({ffmpeg: process.execPath, ffprobe: process.execPath})
      .run(['-e', 'setTimeout(() => {}, 60000)'], {signal: abort.signal});
    setTimeout(() => abort.abort(), 100);
    const err = await run.catch((e: Error) => e);
    expect(err).to.be.instanceOf(Error);
    expect(Date.now() - started).to.be.lessThan(5000);
  });
});
