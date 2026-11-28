import {expect} from 'chai';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as crypto from 'node:crypto';
import {HLSTranscoder, hlsArgs, isUsablePlaylist, normalizeTargetDuration} from '../src/hls';
import {FFmpeg, FFmpegRunOptions, FfprobeData, IFFmpeg, resolveFFmpegPaths} from '../src/ffmpeg';

const TMP = path.join(__dirname, 'tmp');
const MEDIA = path.join(TMP, 'media');
const TEMP = path.join(TMP, 'temp');
const quiet = {debug: () => undefined, warn: () => undefined, error: () => undefined};
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// the real ffmpeg of the pigallery2 install the tests run in (the dev container's /app), else the PATH
const realFFmpeg = () => new FFmpeg(resolveFFmpegPaths(process.env['PIGALLERY2_ROOT'] || '/app'));

const GOOD_PLAYLIST = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:6', '#EXT-X-MAP:URI="init.mp4"',
  '#EXTINF:6.0,', 'segment_000.m4s', '#EXT-X-ENDLIST', ''].join('\n');
// what a `-c copy` from a timestamp-less container used to leave behind
const WRECK_PLAYLIST = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:0', '#EXT-X-MAP:URI="init.mp4"',
  '#EXTINF:0.000000,', 'segment_000.m4s', '#EXT-X-ENDLIST', ''].join('\n');

/**
 * An ffmpeg whose probe reports the given codecs and whose run is `onRun`
 * (default: write a good playlist + init + one segment and exit 0).
 */
class FakeFFmpeg implements IFFmpeg {
  runs: string[][] = [];

  constructor(private codecs = {video: 'h264', audio: 'aac'},
              private onRun: (args: string[], o: FFmpegRunOptions) => Promise<void> = FakeFFmpeg.writes(GOOD_PLAYLIST)) {
  }

  static writes(playlist: string, delayMs = 10) {
    return async (args: string[]): Promise<void> => {
      await sleep(delayMs);
      const out = args[args.length - 1];
      await fs.promises.writeFile(path.join(path.dirname(out), 'init.mp4'), Buffer.alloc(4));
      await fs.promises.writeFile(path.join(path.dirname(out), 'segment_000.m4s'), Buffer.alloc(4));
      await fs.promises.writeFile(out, playlist);
    };
  }

  /** runs until aborted, like a long transcode */
  static hangs() {
    return (args: string[], o: FFmpegRunOptions): Promise<void> => new Promise((resolve, reject) => {
      o.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    });
  }

  async probe(): Promise<FfprobeData> {
    return {
      streams: [{codec_type: 'video', codec_name: this.codecs.video, duration: '12'},
        {codec_type: 'audio', codec_name: this.codecs.audio}],
      format: {}
    };
  }

  run(args: string[], o: FFmpegRunOptions = {}): Promise<void> {
    this.runs.push(args);
    return this.onRun(args, o);
  }
}

interface FakeRes {
  statusCode: number;
  body: unknown;
  headers: Record<string, string>;
  ended: boolean;
}

const makeRes = () => {
  const res = {statusCode: 200, body: null, headers: {}, ended: false} as FakeRes & Record<string, unknown>;
  res['status'] = (c: number) => {
    res.statusCode = c;
    return res;
  };
  const end = (b?: unknown) => {
    res.body = b ?? null;
    res.ended = true;
    return res;
  };
  res['json'] = end;
  res['send'] = end;
  res['end'] = end;
  res['sendFile'] = end;
  res['setHeader'] = (k: string, v: string) => {
    res.headers[k] = v;
  };
  return res;
};

describe('HLSTranscoder', () => {
  let transcoder: HLSTranscoder;
  let ffmpeg: FakeFFmpeg;

  const use = (f: IFFmpeg) => {
    transcoder?.killAllJobs();
    transcoder = new HLSTranscoder({folders: {ImageFolder: MEDIA, TempFolder: TEMP}, ffmpeg: f, logger: quiet});
  };
  const request = async (mediaPath: string, filename = 'playlist.m3u8') => {
    const res = makeRes();
    let error: unknown = null;
    await transcoder.serve({params: {mediaPath, filename}} as never, res as never, (e?: unknown) => {
      error = e;
    });
    return {res, error};
  };
  const media = async (name: string): Promise<string> => {
    await fs.promises.mkdir(MEDIA, {recursive: true});
    await fs.promises.writeFile(path.join(MEDIA, name), 'not really a video');
    return name;
  };
  const cacheDirOf = async (name: string): Promise<string> => {
    const full = path.join(MEDIA, name);
    const stat = await fs.promises.stat(full);
    return path.join(TEMP, 'hls', crypto.createHash('sha256').update(full + stat.mtimeMs.toString()).digest('hex'));
  };
  const plant = async (name: string, playlist: string): Promise<string> => {
    const dir = await cacheDirOf(name);
    await fs.promises.mkdir(dir, {recursive: true});
    await fs.promises.writeFile(path.join(dir, 'playlist.m3u8'), playlist);
    return dir;
  };

  beforeEach(async () => {
    await fs.promises.rm(TMP, {recursive: true, force: true});
    ffmpeg = new FakeFFmpeg();
    use(ffmpeg);
  });

  afterEach(async () => {
    transcoder.killAllJobs();
    await sleep(20);
    await fs.promises.rm(TMP, {recursive: true, force: true});
  });

  describe('playlist helpers', () => {
    it('should accept a finished playlist only if a segment declares media', () => {
      expect(isUsablePlaylist(GOOD_PLAYLIST)).to.equal(true);
      expect(isUsablePlaylist(WRECK_PLAYLIST)).to.equal(false);
      expect(isUsablePlaylist(GOOD_PLAYLIST.replace('#EXT-X-ENDLIST', ''))).to.equal(false);
      // a sub-half-second clip: TARGETDURATION rounds to 0, the segment is real
      expect(isUsablePlaylist(GOOD_PLAYLIST.replace(':6\n', ':0\n').replace('6.0,', '0.34,'))).to.equal(true);
    });

    it('should rewrite only a literal TARGETDURATION:0', () => {
      expect(normalizeTargetDuration('#EXT-X-TARGETDURATION:0\n')).to.equal('#EXT-X-TARGETDURATION:1\n');
      expect(normalizeTargetDuration('#EXT-X-TARGETDURATION:10\n')).to.equal('#EXT-X-TARGETDURATION:10\n');
    });

    it('should build the stream copy and the re-encode commands', () => {
      const copy = hlsArgs('/in.avi', '/c', true);
      // +genpts is an input option: before -i
      expect(copy.slice(0, 4)).to.deep.equal(['-fflags', '+genpts', '-i', '/in.avi']);
      expect(copy).to.include.members(['-bsf:a', 'aac_adtstoasc']);
      expect(copy.join(' ')).to.contain('-vcodec copy');
      const encode = hlsArgs('/in.rm', '/c', false);
      expect(encode.join(' ')).to.contain('-vcodec libx264').and.to.contain('-force_key_frames');
      expect(encode).to.not.include('aac_adtstoasc');
      // -avoid_negative_ts is an output option
      expect(encode.indexOf('-avoid_negative_ts')).to.be.greaterThan(encode.indexOf('-i'));
      expect(encode[encode.length - 1]).to.equal(path.join('/c', 'playlist.m3u8'));
    });
  });

  it('should keep its cache under TempFolder/hls', () => {
    expect(transcoder.cacheRoot).to.equal(path.join(TEMP, 'hls'));
  });

  it('should not throw when killing with no jobs', () => {
    expect(() => transcoder.killAllJobs()).to.not.throw();
  });

  it('should answer 404 for a media that does not exist', async () => {
    const {res, error} = await request('nonexistent.mkv');
    expect(error).to.equal(null);
    expect(res.statusCode).to.equal(404);
    expect(ffmpeg.runs).to.deep.equal([]);
  });

  it('should answer 404 for a file name the transcoder never writes', async () => {
    await media('v.mkv');
    for (const f of ['../../etc/passwd', 'playlist.m3u8.bak', 'segment_1.ts', 'x.mp4']) {
      expect((await request('v.mkv', f)).res.statusCode, f).to.equal(404);
    }
    expect(ffmpeg.runs).to.deep.equal([]);
  });

  it('should serve a complete cached playlist without running ffmpeg', async () => {
    const dir = await plant(await media('v.mkv'), GOOD_PLAYLIST);
    const {res} = await request('v.mkv');
    expect(res.statusCode).to.equal(200);
    expect(res.body).to.equal(path.join(dir, 'playlist.m3u8')); // sendFile
    expect(res.headers['Content-Type']).to.equal('application/vnd.apple.mpegurl');
    expect(ffmpeg.runs).to.deep.equal([]);
  });

  it('should serve init.mp4 and segments with their content types', async () => {
    const dir = await plant(await media('v.mkv'), GOOD_PLAYLIST);
    await fs.promises.writeFile(path.join(dir, 'init.mp4'), Buffer.alloc(4));
    await fs.promises.writeFile(path.join(dir, 'segment_000.m4s'), Buffer.alloc(4));
    expect((await request('v.mkv', 'init.mp4')).res.headers['Content-Type']).to.equal('video/mp4');
    const seg = (await request('v.mkv', 'segment_000.m4s')).res;
    expect(seg.headers['Content-Type']).to.equal('video/iso.segment');
    expect(seg.body).to.equal(path.join(dir, 'segment_000.m4s'));
  });

  it('should transcode a playlist that was interrupted (no ENDLIST) again', async () => {
    await plant(await media('v.mkv'), '#EXTM3U\n#EXT-X-VERSION:7\nsegment_000.m4s\n');
    const {res} = await request('v.mkv');
    expect(ffmpeg.runs).to.have.lengthOf(1);
    expect(res.statusCode).to.equal(200);
    expect(res.body).to.contain('#EXT-X-TARGETDURATION:6');
  });

  it('should NOT adopt a finished-looking playlist that declares no media', async () => {
    // The HLS muxer writes ENDLIST even when FFmpeg aborts mid-stream; adopting
    // this made a failed transcode permanent, across restarts.
    await plant(await media('v.mkv'), WRECK_PLAYLIST);
    const {res} = await request('v.mkv');
    expect(ffmpeg.runs, 'the wreck was adopted').to.have.lengthOf(1);
    expect(res.body).to.not.contain('TARGETDURATION:0');
  });

  it('should try a stream copy for h264 + aac and a re-encode for anything else', async () => {
    await request(await media('a.mp4'));
    use(ffmpeg = new FakeFFmpeg({video: 'rv40', audio: 'cook'}));
    await request(await media('b.rm'));
    expect(ffmpeg.runs[0].join(' ')).to.contain('-vcodec libx264');
  });

  it('should fall back to a re-encode when the stream copy fails', async () => {
    use(ffmpeg = new FakeFFmpeg(undefined, async (args) => {
      if (args.includes('copy')) {
        await sleep(10);
        throw new Error('Malformed AAC bitstream detected');
      }
      return FakeFFmpeg.writes(GOOD_PLAYLIST)(args);
    }));
    const {res} = await request(await media('v.ts'));
    expect(ffmpeg.runs.map(a => a.includes('copy'))).to.deep.equal([true, false]);
    expect(res.statusCode).to.equal(200);
    expect(res.body).to.contain('#EXT-X-ENDLIST');
  });

  it('should NOT serve a transcode that exited 0 with no playable media, and leave no cache', async () => {
    use(ffmpeg = new FakeFFmpeg(undefined, FakeFFmpeg.writes(WRECK_PLAYLIST)));
    const name = await media('v.avi');
    const {res} = await request(name);
    expect(res.statusCode, 'a playlist declaring no media was served').to.equal(500);
    // the copy and its re-encode fallback both end this way
    expect(ffmpeg.runs).to.have.lengthOf(2);
    await sleep(100);
    expect(fs.existsSync(path.join(await cacheDirOf(name), 'playlist.m3u8')), 'left for adoption').to.equal(false);
  });

  it('should answer a failed media at once on the next request, without running ffmpeg again', async () => {
    use(ffmpeg = new FakeFFmpeg(undefined, () => Promise.reject(new Error('Invalid data found'))));
    const name = await media('v.avi');
    expect((await request(name)).res.statusCode).to.equal(500);
    const started = Date.now();
    expect((await request(name, 'segment_000.m4s')).res.statusCode).to.equal(500);
    expect(Date.now() - started).to.be.lessThan(1000);
    expect(ffmpeg.runs).to.have.lengthOf(2);
  });

  it('should run one transcode for concurrent requests of a media', async () => {
    use(ffmpeg = new FakeFFmpeg(undefined, FakeFFmpeg.writes(GOOD_PLAYLIST, 200)));
    const name = await media('v.mkv');
    const results = await Promise.all([request(name), request(name), request(name, 'init.mp4')]);
    expect(ffmpeg.runs).to.have.lengthOf(1);
    expect(results.map(r => r.res.statusCode)).to.deep.equal([200, 200, 200]);
  });

  it('should restart a running transcode whose folder was deleted', async () => {
    // e.g. the Temp Folder Cleaning job ran during playback
    const aborted: boolean[] = [];
    use(ffmpeg = new FakeFFmpeg(undefined, (args, o) => {
      const run = ffmpeg.runs.length;
      if (run === 1) {
        return new Promise((resolve, reject) => o.signal?.addEventListener('abort', () => {
          aborted.push(true);
          reject(new Error('aborted'));
        }));
      }
      return FakeFFmpeg.writes(GOOD_PLAYLIST)(args);
    }));
    const name = await media('v.mkv');
    void request(name, 'init.mp4');
    await sleep(50);
    await fs.promises.rm(path.join(TEMP, 'hls'), {recursive: true, force: true});
    const {res} = await request(name);
    expect(aborted).to.deep.equal([true]);
    expect(ffmpeg.runs).to.have.lengthOf(2);
    expect(res.statusCode).to.equal(200);
  });

  it('should stop running transcodes on killAllJobs', async () => {
    let aborted = false;
    use(ffmpeg = new FakeFFmpeg(undefined, (args, o) => new Promise((resolve, reject) => {
      o.signal?.addEventListener('abort', () => {
        aborted = true;
        reject(new Error('aborted'));
      });
    })));
    void request(await media('v.mkv'), 'init.mp4');
    await sleep(50);
    transcoder.killAllJobs();
    expect(aborted).to.equal(true);
    // a deliberate stop is not retried as a re-encode
    await sleep(50);
    expect(ffmpeg.runs).to.have.lengthOf(1);
  });

  describe('with the real ffmpeg', function () {
    this.timeout(60_000);

    it('should serve and cache a clip too short for FFmpeg to round TARGETDURATION up', async () => {
      // FFmpeg ROUNDS #EXT-X-TARGETDURATION, so every transcode under half a
      // second is written as `:0`, the same shape a crashed stream copy leaves
      // behind, from a healthy input. Rejecting it cost a transcode per start.
      const real = realFFmpeg();
      await fs.promises.mkdir(MEDIA, {recursive: true});
      await real.run(['-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=25',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-y', '-t', '0.3',
        '-vcodec', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-acodec', 'aac', '-shortest',
        path.join(MEDIA, 'tiny.mp4')]);
      use(real);

      const first = (await request('tiny.mp4')).res;
      expect(first.statusCode, 'a sub-half-second clip was rejected').to.equal(200);
      expect(first.body).to.contain('#EXT-X-TARGETDURATION:1').and.to.not.contain('#EXT-X-TARGETDURATION:0');

      await sleep(500); // the completion handler validates and rewrites on disk
      const second = (await request('tiny.mp4')).res;
      expect(second.statusCode, 'the completed transcode was not cached').to.equal(200);
      expect(await fs.promises.readFile(second.body as string, 'utf8')).to.contain('#EXT-X-TARGETDURATION:1');
    });
  });
});
