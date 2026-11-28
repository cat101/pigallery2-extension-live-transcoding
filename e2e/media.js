/*
 * Builds the synthetic test media with the FFmpeg of the PiGallery2 image, so
 * the host needs no FFmpeg. testsrc2 moves, so a human watching a run sees
 * playback advance; sine gives a real audio stream, without which the codec
 * check would pick the stream copy for the wrong reason.
 * Each file is made once; delete e2e/run/media to rebuild.
 */
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const VIDEOS = [
  // browsers play it: must never reach the extension
  {name: 'native.mp4', vcodec: 'libx264', acodec: 'aac', seconds: 4},
  // listed as needing transcoding, but Chrome demuxes it: must not reach the extension either
  {name: 'mkv-native.mkv', vcodec: 'libx264', acodec: 'aac', seconds: 8},
  // h264 + aac: the stream copy path. AVI has no packet timestamps, TS has ADTS audio.
  {name: 'transmux.avi', vcodec: 'libx264', acodec: 'aac', seconds: 8},
  {name: 'transmux-ts.ts', vcodec: 'libx264', acodec: 'aac', seconds: 8},
  // mpeg4 + mp3: the re-encode path
  {name: 'reencode.avi', vcodec: 'mpeg4', acodec: 'mp3', seconds: 8},
  // long enough that the playlist visibly grows while FFmpeg works
  {name: 'long-reencode.avi', vcodec: 'mpeg4', acodec: 'mp3', seconds: 48},
];

module.exports = function buildMedia(image) {
  const dir = path.join(__dirname, 'run', 'media', 'video');
  fs.mkdirSync(dir, {recursive: true});
  for (const v of VIDEOS) {
    if (fs.existsSync(path.join(dir, v.name))) {
      continue;
    }
    execFileSync('docker', ['run', '--rm', '--entrypoint', 'ffmpeg', '-v', `${dir}:/out`, image,
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', `testsrc2=size=160x120:rate=15:duration=${v.seconds}`,
      '-f', 'lavfi', '-i', `sine=frequency=440:duration=${v.seconds}`,
      '-c:v', v.vcodec, '-pix_fmt', 'yuv420p', '-g', '30', '-b:v', '120k',
      '-c:a', v.acodec === 'mp3' ? 'libmp3lame' : v.acodec, '-b:a', '64k',
      '-shortest', '/out/' + v.name], {stdio: 'inherit'});
  }
};
