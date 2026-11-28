"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.FFmpeg = exports.resolveFFmpegPaths = void 0;
const node_child_process_1 = require("node:child_process");
const path = __importStar(require("node:path"));
const tryResolve = (load) => {
    try {
        return load();
    }
    catch {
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
const resolveFFmpegPaths = (appRoot) => {
    const req = (id) => require(require.resolve(id, { paths: [appRoot] }));
    return {
        ffmpeg: tryResolve(() => req('ffmpeg-static')) || process.env['FFMPEG_PATH'] || 'ffmpeg',
        ffprobe: tryResolve(() => req('ffprobe-static').path) ||
            process.env['FFPROBE_PATH'] || 'ffprobe'
    };
};
exports.resolveFFmpegPaths = resolveFFmpegPaths;
/**
 * Thin wrapper over the ffmpeg and ffprobe executables.
 */
class FFmpeg {
    paths;
    /** stderr lines kept for the error message of a failed run */
    static ERROR_LINES = 20;
    constructor(paths) {
        this.paths = paths;
    }
    async probe(file) {
        const stdout = await this.spawn(this.paths.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], {}, true);
        const data = JSON.parse(stdout);
        return { streams: data.streams || [], format: data.format || {} };
    }
    async run(args, options = {}) {
        await this.spawn(this.paths.ffmpeg, args, options, false);
    }
    spawn(bin, args, options, collectStdout) {
        const cmd = [bin, ...args].join(' ');
        options.onStart?.(cmd);
        return new Promise((resolve, reject) => {
            const proc = (0, node_child_process_1.spawn)(bin, args, { windowsHide: true, signal: options.signal });
            const stdout = [];
            const lastLines = [];
            let partialLine = '';
            const onLine = (line) => {
                if (line.length === 0) {
                    return;
                }
                lastLines.push(line);
                if (lastLines.length > FFmpeg.ERROR_LINES) {
                    lastLines.shift();
                }
            };
            proc.stdout.on('data', (chunk) => {
                if (collectStdout) {
                    stdout.push(chunk);
                }
            });
            proc.stderr.setEncoding('utf8');
            proc.stderr.on('data', (chunk) => {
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
exports.FFmpeg = FFmpeg;
