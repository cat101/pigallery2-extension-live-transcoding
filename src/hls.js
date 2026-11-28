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
exports.HLSTranscoder = exports.hlsArgs = exports.normalizeTargetDuration = exports.isUsablePlaylist = exports.HLS_FILENAME_RE = exports.SEGMENT_DURATION_SEC = void 0;
const path = __importStar(require("node:path"));
const crypto = __importStar(require("node:crypto"));
const node_fs_1 = require("node:fs");
exports.SEGMENT_DURATION_SEC = 6;
const SEGMENT_WAIT_TIMEOUT_MS = 30_000;
const SEGMENT_POLL_INTERVAL_MS = 100;
// Minimum segments to deliver on the FIRST response. hls.js treats a 1-segment
// EVENT playlist as a barely-keeping-up live stream and waits ~10 s before asking
// again. With 3 segments (18 s of content) it pre-buffers eagerly and re-polls
// immediately. If FFmpeg hasn't produced 3 segments within FIRST_RESPONSE_WAIT_MS
// we return whatever is available (at least 1 segment).
const FIRST_RESPONSE_MIN_SEGMENTS = 3;
const FIRST_RESPONSE_WAIT_MS = 3_000;
const LOG_TAG = '[HLS]';
// The only filenames FFmpeg writes into a cache dir and that the player ever
// requests: the playlist, the fMP4 init segment and segment_NNN.m4s. Anything
// else is either a typo or an attempt to traverse — rejected before any FS touch.
exports.HLS_FILENAME_RE = /^(playlist\.m3u8|init\.mp4|segment_\d+\.m4s)$/;
/**
 * Is a playlist a transcode we can actually serve?
 *
 * `#EXT-X-ENDLIST` alone is not the answer, which is the trap this function
 * exists for: the HLS muxer writes ENDLIST on its way out even when FFmpeg
 * aborts mid-stream. A crashed `-c copy` therefore leaves behind a playlist
 * that looks finished, and treating ENDLIST as "complete" makes the wreckage
 * permanent — it is re-served on every later request and survives restarts.
 *
 * The one thing that actually distinguishes wreckage from a stream is whether
 * any segment declares real media. Copying from a container that carries no
 * packet timestamps (AVI) produces `#EXTINF:0.000000` — which hls.js reads as
 * a complete playlist containing nothing, and stalls on forever.
 *
 * TARGETDURATION is deliberately NOT part of this test. FFmpeg rounds it to
 * the nearest integer, so every transcode shorter than 0.5 s is written as
 * `#EXT-X-TARGETDURATION:0` with perfectly good segments beside it. Requiring
 * a non-zero value here rejected those as broken; see normalizeTargetDuration.
 */
const isUsablePlaylist = (content) => content.includes('#EXT-X-ENDLIST') &&
    content.split('\n').some(raw => {
        const line = raw.trim();
        return line.startsWith('#EXTINF:') && parseFloat(line.substring('#EXTINF:'.length)) > 0;
    });
exports.isUsablePlaylist = isUsablePlaylist;
/**
 * `#EXT-X-TARGETDURATION:0` is out of spec — RFC 8216 §4.3.3.1 requires that
 * no segment exceed it, and a 0.34 s segment does. FFmpeg emits it anyway for
 * any output under half a second, because it rounds rather than ceils.
 *
 * hls.js clamps the value back to 1 and plays such a playlist regardless, so
 * this is not what breaks playback. It is rewritten because nothing else in
 * the chain — Safari's native HLS, a proxy, a future hls.js — is obliged to be
 * that forgiving, and 1 is correct for every segment this can apply to.
 *
 * Only the literal 0 is touched. Any other value is FFmpeg's own rounding of a
 * real segment length and must be left alone.
 */
const normalizeTargetDuration = (content) => content.replace(/#EXT-X-TARGETDURATION:0(?!\d)/, '#EXT-X-TARGETDURATION:1');
exports.normalizeTargetDuration = normalizeTargetDuration;
const countSegments = (content) => content.split('\n').filter(l => {
    const t = l.trim();
    return t.length > 0 && !t.startsWith('#');
}).length;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const exists = async (p) => {
    try {
        await node_fs_1.promises.access(p);
        return true;
    }
    catch {
        return false;
    }
};
/**
 * The ffmpeg arguments of one HLS transcode: input options, input, -y, codecs, output options, output.
 */
const hlsArgs = (inputPath, cacheDir, transmuxMode) => {
    // Reconstruct missing presentation timestamps at the DEMUXER, before any
    // muxing decision is made. An input option, so it must come before -i.
    //
    // AVI records a global frame rate in its header and no per-packet PTS/DTS.
    // With `-c copy` there is no decoder in the pipeline to derive them, so
    // FFmpeg hands the fMP4 muxer packets with unset timestamps ("pts has no
    // value", repeated once per frame) and the muxer, having no durations to
    // add up, emits `#EXT-X-TARGETDURATION:0` and a single `#EXTINF:0.000000`.
    // +genpts makes the demuxer generate them from the header frame rate.
    // Harmless where timestamps already exist — mp4/mkv/ts are unaffected.
    const args = ['-fflags', '+genpts', '-i', inputPath, '-y'];
    if (transmuxMode) {
        args.push('-acodec', 'copy', '-vcodec', 'copy', 
        // MPEG-TS carries AAC in ADTS framing, which fMP4 cannot hold: the muxer
        // refuses with "Malformed AAC bitstream detected" and the whole job dies
        // after a handful of frames. The filter rewrites ADTS headers into the
        // AudioSpecificConfig form fMP4 wants. Unconditional on purpose: it keys
        // off the ADTS syncword and passes non-ADTS packets through untouched.
        '-bsf:a', 'aac_adtstoasc');
    }
    else {
        args.push('-acodec', 'aac', '-vcodec', 'libx264', '-preset', 'veryfast', '-crf', '23', '-b:a', '128k', '-ac', '2', 
        // Force an IDR keyframe every SEGMENT_DURATION_SEC seconds so FFmpeg can
        // always cut at the requested boundary. Without this, segments follow the
        // source file's keyframe spacing (often 10-15 s for RealMedia), which means
        // TARGETDURATION is double hls_time and each segment takes longer to produce.
        '-force_key_frames', `expr:gte(t,n_forced*${exports.SEGMENT_DURATION_SEC})`);
    }
    args.push(
    // avoid_negative_ts must be an OUTPUT option (muxer-level flag)
    '-avoid_negative_ts', 'make_zero', '-hls_time', String(exports.SEGMENT_DURATION_SEC), '-hls_list_size', '0', '-hls_playlist_type', 'event', '-hls_init_time', '0', '-hls_segment_type', 'fmp4', '-hls_segment_filename', path.join(cacheDir, 'segment_%03d.m4s'), '-hls_flags', 'independent_segments+discont_start', path.join(cacheDir, 'playlist.m3u8'));
    return args;
};
exports.hlsArgs = hlsArgs;
/**
 * On-demand HLS transcoding of one video at a time per file, cached in `<TempFolder>/hls/<hash>/`.
 * The hash covers the full path and the mtime, so a changed file is transcoded again.
 */
class HLSTranscoder {
    deps;
    activeJobs = new Map();
    pendingJobs = new Map();
    constructor(deps) {
        this.deps = deps;
    }
    get cacheRoot() {
        return path.join(this.deps.folders.TempFolder, 'hls');
    }
    /**
     * Serves `playlist.m3u8`, `init.mp4` or `segment_NNN.m4s` of a media.
     * Expects the (already authorised and normalized) `req.params.mediaPath` and `req.params.filename`.
     */
    async serve(req, res, next) {
        const filename = req.params['filename'];
        if (!exports.HLS_FILENAME_RE.test(filename)) {
            res.status(404).end();
            return;
        }
        if (filename === 'playlist.m3u8') {
            return this.servePlaylist(req, res, next);
        }
        return this.serveSegmentFile(req, res, next);
    }
    async servePlaylist(req, res, next) {
        try {
            const fullMediaPath = await this.fullMediaPath(req, res);
            if (!fullMediaPath) {
                return;
            }
            const job = await this.getOrStartJob(fullMediaPath);
            const playlistPath = path.join(job.cacheDir, 'playlist.m3u8');
            if (job.failed) {
                // FFmpeg could not produce a stream for this file, stream copy and
                // re-encode both. A 200 carrying whatever FFmpeg wrote before it died
                // would leave the player spinning.
                res.status(500).json({ message: 'Video could not be transcoded' });
                return;
            }
            if (job.done) {
                // complete cached transcode: the cache key covers the mtime, so it is effectively immutable
                res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
                res.sendFile(playlistPath);
                return;
            }
            // Long-poll: hold the connection until FFmpeg writes a new segment (or ENDLIST).
            // The server responds the moment new content is available instead of
            // waiting for hls.js's fixed poll interval.
            const ready = await this.waitForNewContent(job);
            if (!ready) {
                if (job.failed) {
                    res.status(500).json({ message: 'Video could not be transcoded' });
                }
                else {
                    res.status(503).json({ message: 'Playlist not ready in time' });
                }
                return;
            }
            // Read the file and res.send() it instead of sendFile(), so Express does
            // NOT generate an ETag. With an ETag, browsers send If-None-Match on
            // re-polls and get 304 Not Modified — hls.js stalls, seeing no new segments.
            const content = await node_fs_1.promises.readFile(playlistPath, 'utf8');
            // waitForNewContent returns the moment it sees ENDLIST, which can be
            // before the completion handler has finished validating what FFmpeg
            // wrote. Validate the bytes about to be sent rather than a flag that may
            // be one tick behind.
            if (content.includes('#EXT-X-ENDLIST') && !(0, exports.isUsablePlaylist)(content)) {
                res.status(500).json({ message: 'Video could not be transcoded' });
                return;
            }
            res.setHeader('Cache-Control', 'no-cache, no-store');
            res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
            res.send((0, exports.normalizeTargetDuration)(content));
        }
        catch (err) {
            next(err);
        }
    }
    async serveSegmentFile(req, res, next) {
        try {
            const filename = req.params['filename'];
            if (!exports.HLS_FILENAME_RE.test(filename) || filename === 'playlist.m3u8') {
                res.status(404).end();
                return;
            }
            const fullMediaPath = await this.fullMediaPath(req, res);
            if (!fullMediaPath) {
                return;
            }
            // Also called for a segment, as the server may have restarted since the
            // playlist request. Idempotent: an in-memory hit returns instantly.
            const job = await this.getOrStartJob(fullMediaPath);
            const filePath = path.join(job.cacheDir, filename);
            if (!await this.waitForFile(filePath, job)) {
                if (job.failed) {
                    res.status(500).json({ message: 'Video could not be transcoded' });
                }
                else {
                    res.status(503).json({ message: 'Segment not ready in time' });
                }
                return;
            }
            res.setHeader('Content-Type', filename === 'init.mp4' ? 'video/mp4' : 'video/iso.segment');
            res.sendFile(filePath);
        }
        catch (err) {
            next(err);
        }
    }
    /**
     * Stops every running FFmpeg and forgets the jobs. Their output stays on disk:
     * an unfinished one is not adopted later (no usable ENDLIST), a finished one is.
     */
    killAllJobs() {
        for (const job of this.activeJobs.values()) {
            if (job.abort && !job.done) {
                job.abort.abort();
            }
        }
        this.activeJobs.clear();
    }
    /** the absolute path of an existing media file, or answers 404 (null) */
    async fullMediaPath(req, res) {
        const fullMediaPath = path.join(this.deps.folders.ImageFolder, req.params['mediaPath']);
        try {
            if ((await node_fs_1.promises.stat(fullMediaPath)).isFile()) {
                return fullMediaPath;
            }
        }
        catch {
            // not there: same answer as a media the user may not see
        }
        res.status(404).end();
        return null;
    }
    async detectCodecs(videoPath) {
        const data = await this.deps.ffmpeg.probe(videoPath);
        let video = '';
        let audio = '';
        let duration = 0;
        for (const stream of data.streams) {
            if (stream.codec_type === 'video' && !video) {
                video = stream.codec_name || '';
                if (!duration && stream.duration) {
                    duration = parseFloat(stream.duration);
                }
            }
            if (stream.codec_type === 'audio' && !audio) {
                audio = stream.codec_name || '';
            }
        }
        if (!duration && data.format.duration) {
            duration = parseFloat(data.format.duration);
        }
        return { video, audio, duration };
    }
    spawnHLSJob(inputPath, cacheDir, transmuxMode, onError) {
        const abort = new AbortController();
        const { logger } = this.deps;
        const onEnd = async () => {
            // Exit 0 is not the same as "produced something playable". FFmpeg can
            // finish cleanly on an input whose video stream it could not read and
            // still write a playlist that declares no media; nothing reports an
            // error for that.
            const job = this.activeJobs.get(cacheDir);
            if (!job) {
                return;
            }
            const playlistPath = path.join(cacheDir, 'playlist.m3u8');
            try {
                const content = await node_fs_1.promises.readFile(playlistPath, 'utf8');
                if (!(0, exports.isUsablePlaylist)(content)) {
                    // Routed through onError rather than failing here, so that a stream
                    // copy which ends this way still gets its re-encode fallback — the
                    // same second chance a crashing copy gets.
                    logger.error(LOG_TAG, 'FFmpeg exited 0 with no playable output for ' + inputPath);
                    onError(new Error('no playable output'));
                    return;
                }
                const fixed = (0, exports.normalizeTargetDuration)(content);
                if (fixed !== content) {
                    await node_fs_1.promises.writeFile(playlistPath, fixed);
                }
                job.done = true;
            }
            catch (e) {
                logger.error(LOG_TAG, 'could not validate the finished playlist for ' + inputPath + ':', e);
                onError(e instanceof Error ? e : new Error(String(e)));
            }
        };
        void this.deps.ffmpeg.run((0, exports.hlsArgs)(inputPath, cacheDir, transmuxMode), {
            signal: abort.signal,
            onStart: (cmdLine) => logger.debug(LOG_TAG, 'FFmpeg started:', cmdLine)
        }).then(onEnd, (err) => {
            // A deliberate kill (killAllJobs) is not a failure: retrying it as a
            // re-encode would restart exactly the work the caller just stopped.
            if (abort.signal.aborted) {
                return;
            }
            logger.error(LOG_TAG, 'FFmpeg error for ' + inputPath + ':', err.message);
            onError(err);
        });
        return abort;
    }
    async getOrStartJob(fullMediaPath) {
        const stat = await node_fs_1.promises.stat(fullMediaPath);
        const hash = crypto.createHash('sha256').update(fullMediaPath + stat.mtimeMs.toString()).digest('hex');
        const cacheDir = path.join(this.cacheRoot, hash);
        // The player asks for the playlist and init.mp4 at once: without this,
        // each request of the first moment found no job and started its own FFmpeg.
        let pending = this.pendingJobs.get(cacheDir);
        if (!pending) {
            pending = this.findOrStartJob(fullMediaPath, cacheDir).finally(() => this.pendingJobs.delete(cacheDir));
            this.pendingJobs.set(cacheDir, pending);
        }
        return pending;
    }
    async findOrStartJob(fullMediaPath, cacheDir) {
        const playlistPath = path.join(cacheDir, 'playlist.m3u8');
        const existing = this.activeJobs.get(cacheDir);
        if (existing) {
            if (existing.failed || existing.restarting) {
                return existing;
            }
            // A running job whose folder is gone (Temp Folder Cleaning, or a manual
            // delete) would never produce a file again: stop it and start over.
            // A finished one whose playlist is gone is simply transcoded again.
            if (await exists(existing.done ? playlistPath : cacheDir)) {
                return existing;
            }
            existing.abort?.abort();
            this.activeJobs.delete(cacheDir);
        }
        // Cache already on disk (from a previous server run)
        try {
            const content = await node_fs_1.promises.readFile(playlistPath, 'utf8');
            if ((0, exports.isUsablePlaylist)(content)) {
                const { duration } = await this.detectCodecs(fullMediaPath);
                const job = {
                    cacheDir, duration, segmentCount: Math.ceil(duration / exports.SEGMENT_DURATION_SEC),
                    abort: null, done: true, failed: false, restarting: false
                };
                this.activeJobs.set(cacheDir, job);
                return job;
            }
            // Either an interrupted transcode (no ENDLIST) or one that looks finished
            // but declares no playable media (a crashed `-c copy`). Neither can be
            // served, and adopting the second kind is what made a broken stream
            // permanent. Delete and transcode again.
            await node_fs_1.promises.rm(cacheDir, { recursive: true, force: true });
        }
        catch {
            // not cached yet
        }
        const { video, audio, duration } = await this.detectCodecs(fullMediaPath);
        await node_fs_1.promises.mkdir(cacheDir, { recursive: true });
        const job = {
            cacheDir, duration, segmentCount: Math.ceil(duration / exports.SEGMENT_DURATION_SEC),
            abort: null, done: false, failed: false, restarting: false
        };
        this.activeJobs.set(cacheDir, job);
        // Codec names cannot decide whether `-c copy` will work: whether the
        // container carries per-packet timestamps and how the elementary stream is
        // framed also decide it (h264+aac in an AVI and in an MPEG-TS both pass the
        // codec test and both failed, differently). So the fast path is an attempt
        // rather than a prediction: try it, and when FFmpeg actually fails, fall
        // back to the full re-encode that works for everything. A client already
        // long-polling the playlist only sees a slightly later first segment.
        const start = (transmux) => {
            job.abort = this.spawnHLSJob(fullMediaPath, cacheDir, transmux, () => {
                void (async () => {
                    job.restarting = true;
                    // Remove the partial output before anything can adopt it: the HLS
                    // muxer writes #EXT-X-ENDLIST even when FFmpeg aborts, so what is on
                    // disk right now looks like a finished transcode.
                    await node_fs_1.promises.rm(cacheDir, { recursive: true, force: true }).catch(() => undefined);
                    if (transmux) {
                        this.deps.logger.warn(LOG_TAG, 'stream copy failed for ' + fullMediaPath +
                            ' — falling back to a full re-encode');
                        try {
                            await node_fs_1.promises.mkdir(cacheDir, { recursive: true });
                            job.restarting = false;
                            start(false);
                            return;
                        }
                        catch (e) {
                            this.deps.logger.error(LOG_TAG, 'could not start the re-encode fallback for ' + fullMediaPath + ':', e);
                        }
                    }
                    // Re-encoding failed too (or could not be started). The handlers
                    // answer with an error instead of serving what FFmpeg left behind.
                    job.restarting = false;
                    job.failed = true;
                })();
            });
        };
        start(video === 'h264' && (audio === 'aac' || audio === 'mp3'));
        return job;
    }
    async waitForFile(filePath, job) {
        const deadline = Date.now() + SEGMENT_WAIT_TIMEOUT_MS;
        while (Date.now() < deadline) {
            // A failed job will never produce the file: answer now rather than
            // after the full timeout, which reads as "slow" instead of "impossible".
            if (job.failed) {
                return false;
            }
            if (await exists(filePath)) {
                return true;
            }
            await sleep(SEGMENT_POLL_INTERVAL_MS);
        }
        return false;
    }
    /**
     * Long-poll: blocks until the playlist has MORE segments than it did when the
     * request arrived (or until ENDLIST is written).
     * - First call (knownSegmentCount=0): waits until min(FIRST_RESPONSE_MIN_SEGMENTS,
     *   whatever is available) segments exist, so hls.js pre-buffers eagerly.
     * - Re-poll (knownSegmentCount>0): returns the moment a new segment appears.
     */
    async waitForNewContent(job, knownSegmentCount = 0) {
        const playlistPath = path.join(job.cacheDir, 'playlist.m3u8');
        const initPath = path.join(job.cacheDir, 'init.mp4');
        let baselineCount = knownSegmentCount;
        try {
            const content = await node_fs_1.promises.readFile(playlistPath, 'utf8');
            if (content.includes('#EXT-X-ENDLIST')) {
                return true;
            }
            if (knownSegmentCount > 0) {
                baselineCount = Math.max(knownSegmentCount, countSegments(content));
            }
        }
        catch {
            // playlist not yet created
        }
        let initExists = await exists(initPath);
        const isFirstLoad = knownSegmentCount === 0;
        let firstSegmentSeenAt = 0;
        const deadline = Date.now() + SEGMENT_WAIT_TIMEOUT_MS;
        while (Date.now() < deadline) {
            await sleep(SEGMENT_POLL_INTERVAL_MS);
            // Not reached during the re-encode fallback: that path deletes and
            // recreates the cache dir without setting `failed`, so the ENOENT catch
            // below keeps polling and the client picks up the fallback's segments.
            if (job.failed) {
                return false;
            }
            try {
                const content = await node_fs_1.promises.readFile(playlistPath, 'utf8');
                if (content.includes('#EXT-X-ENDLIST')) {
                    return true;
                }
                const newCount = countSegments(content);
                if (!initExists) {
                    initExists = await exists(initPath);
                    if (!initExists) {
                        continue;
                    }
                }
                if (newCount > 0 && firstSegmentSeenAt === 0) {
                    firstSegmentSeenAt = Date.now();
                }
                if (isFirstLoad) {
                    const waitedEnough = firstSegmentSeenAt > 0 && Date.now() - firstSegmentSeenAt >= FIRST_RESPONSE_WAIT_MS;
                    if (newCount >= FIRST_RESPONSE_MIN_SEGMENTS || (waitedEnough && newCount >= 1)) {
                        return true;
                    }
                }
                else if (newCount > baselineCount) {
                    return true;
                }
            }
            catch {
                // keep polling
            }
        }
        return false;
    }
}
exports.HLSTranscoder = HLSTranscoder;
