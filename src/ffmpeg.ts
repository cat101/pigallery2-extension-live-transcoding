import {spawn} from 'node:child_process';
import * as path from 'node:path';

export interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  duration?: string;
}

export interface FfprobeData {
  streams: FfprobeStream[];
  format: { duration?: string };
}

export interface FFmpegRunOptions {
  /** Called with the full command line before ffmpeg starts. */
  onStart?: (cmd: string) => void;
  /** Aborting it kills ffmpeg (SIGTERM); the run then rejects. */
  signal?: AbortSignal;
}

export interface FFmpegPaths {
  ffmpeg: string;
  ffprobe: string;
}

export interface IFFmpeg {
  probe(file: string): Promise<FfprobeData>;
  run(args: string[], options?: FFmpegRunOptions): Promise<void>;
}

const tryResolve = (load: () => string): string | null => {
  try {
    return load();
  } catch {
    return null; // the optional package is not installed
  }
};

/**
 * The ffmpeg and ffprobe binaries the app itself uses, in the app's order
 * (FFmpegFactory): the optional ffmpeg-static / ffprobe-static packages of the
 * app, then FFMPEG_PATH / FFPROBE_PATH, then the PATH.
 * @param appRoot the app's root folder (ext.paths.Root): its node_modules are searched,
 * never the extension's own, which may hold binaries for another platform.
 */
export const resolveFFmpegPaths = (appRoot: string): FFmpegPaths => {
  const req = (id: string) => require(require.resolve(id, {paths: [appRoot]}));
  return {
    ffmpeg: tryResolve(() => req('ffmpeg-static') as string) || process.env['FFMPEG_PATH'] || 'ffmpeg',
    ffprobe: tryResolve(() => (req('ffprobe-static') as { path: string }).path) ||
      process.env['FFPROBE_PATH'] || 'ffprobe'
  };
};

/**
 * Thin wrapper over the ffmpeg and ffprobe executables.
 */
export class FFmpeg implements IFFmpeg {
  /** stderr lines kept for the error message of a failed run */
  private static readonly ERROR_LINES = 20;

  constructor(private readonly paths: FFmpegPaths) {
  }

  async probe(file: string): Promise<FfprobeData> {
    const stdout = await this.spawn(this.paths.ffprobe,
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], {}, true);
    const data = JSON.parse(stdout) as Partial<FfprobeData>;
    return {streams: data.streams || [], format: data.format || {}};
  }

  async run(args: string[], options: FFmpegRunOptions = {}): Promise<void> {
    await this.spawn(this.paths.ffmpeg, args, options, false);
  }

  private spawn(bin: string, args: string[], options: FFmpegRunOptions, collectStdout: boolean): Promise<string> {
    const cmd = [bin, ...args].join(' ');
    options.onStart?.(cmd);
    return new Promise((resolve, reject) => {
      const proc = spawn(bin, args, {windowsHide: true, signal: options.signal});
      const stdout: Buffer[] = [];
      const lastLines: string[] = [];
      let partialLine = '';
      const onLine = (line: string): void => {
        if (line.length === 0) {
          return;
        }
        lastLines.push(line);
        if (lastLines.length > FFmpeg.ERROR_LINES) {
          lastLines.shift();
        }
      };
      proc.stdout.on('data', (chunk: Buffer) => {
        if (collectStdout) {
          stdout.push(chunk);
        }
      });
      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', (chunk: string) => {
        const lines = (partialLine + chunk).split(/\r\n|\r|\n/);
        partialLine = lines.pop() ?? '';
        lines.forEach(onLine);
      });
      proc.on('error', (err) => {
        reject(new Error('[FFmpeg] cannot run ' + bin + ': ' + err.message));
      });
      proc.on('close', (code, signal) => {
        onLine(partialLine);
        if (code === 0) {
          return resolve(Buffer.concat(stdout).toString('utf8'));
        }
        reject(new Error('[FFmpeg] ' + path.basename(bin) + ' exited with ' +
          (signal ? 'signal ' + signal : 'code ' + code) + ': ' + lastLines.join('\n') + '\nexecuted: ' + cmd));
      });
    });
  }
}
