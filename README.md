# pigallery2-extension-live-transcoding

A [PiGallery2](https://github.com/bpatrik/pigallery2) extension that plays the videos your
browser cannot: RealMedia, AVI, WMV, MPEG-2, old camcorder formats. When such a video fails to
play in the lightbox, the extension transcodes it **on demand** to HLS and streams it while
FFmpeg works, so playback starts after the first few seconds are ready, not after the whole
file. The result is cached, so the next view starts immediately.

Without it, these videos play only after the *Video Converting* job has converted them, which
for a large, old library can mean converting many gigabytes up front.

## How it works

- **Browser:** a small script (loaded on every page, idle until needed) watches the lightbox.
  When the `<source>` of a video in `Media.Video.supportedFormatsWithTranscoding` fails to
  decode, it takes the video over with [hls.js](https://github.com/video-dev/hls.js) (native
  HLS on iOS). A format your browser *can* play never reaches the extension. If HLS fails too,
  the gallery shows its usual "can not play" message.
- **Server:** `GET /pgapi/extension/pigallery2-extension-live-transcoding/hls/<media>/playlist.m3u8`
  starts one FFmpeg per file and answers as segments appear (long-poll, fMP4 segments of 6 s).
  h264 + aac/mp3 is first tried as a stream copy, which is nearly free; anything else, or a
  copy that fails, is re-encoded with libx264 `veryfast`. Only users who may see the media
  (login, sharing link, allowed and denied folders) get an answer.
- **Cache:** `<TempFolder>/hls/<sha256 of path and mtime>/`. A changed file is transcoded
  again. *Temp Folder Cleaning* deletes the cache like any other temp file; a video being
  transcoded at that moment starts over on its next request.

## Requirements

- PiGallery2 3.8 or newer, with FFmpeg (the Docker images have it).
- A server that transcodes faster than real time for the videos you watch: a re-encode of SD
  material is fine on most hardware; HD on a Raspberry Pi is not. Stream copies are cheap.
- Disk for the cache: roughly the size of the converted videos you watch.

PiGallery2 versions with the extension API's `RESTApi.<method>.mediaMiddleware` and
`ui.addScript` need nothing else. On older versions the extension checks media access itself
(and logs a warning saying so), and the browser script must be added by hand: paste this into
**Settings → Server → Custom HTML head** (it is placed inside a `<script>` tag):

```js
(function () {
  var s = document.createElement('script');
  s.src = 'pgapi/extension/pigallery2-extension-live-transcoding/client.js';
  document.head.appendChild(s);
})();
```

## Install

Extensions live in the folder set by `Extensions.folder` (Docker: `config/extensions/`):

```bash
cd <config>/extensions
git clone https://github.com/cat101/pigallery2-extension-live-transcoding.git live-transcoding
```

Restart PiGallery2, or reload the extensions in **Settings → Extensions**. The app installs the
npm dependencies (`hls.js`, the extension kit) on first load. Disable it there with the
extension's **Enabled** switch.

## Development

The app does not transpile TypeScript, so the compiled `.js` is committed next to each `.ts`.

```bash
npm ci
npm run build      # tsc
npm test           # tsc + mocha
```

Most specs use a fake FFmpeg. One runs the real one on a generated 0.3 s clip; it looks for the
app's `ffmpeg-static` under `$PIGALLERY2_ROOT` (default `/app`, the Docker layout), then
`FFMPEG_PATH`, then the `PATH`, the same order the app uses.

### End to end

```bash
npx playwright install chrome   # once: the real Chrome, see below
npm run e2e
```

Starts a throwaway PiGallery2 in Docker (`e2e/docker-compose.yml`, port `E2E_PORT`, default
8099) with this folder mounted as its extension, builds synthetic test videos with the image's
FFmpeg into `e2e/run/`, and drives the lightbox in Chrome: native formats never reach the
extension, h264 in AVI and MPEG-TS is stream-copied, mpeg4 is re-encoded, the timeline grows
while FFmpeg works, a second view comes from the cache, leaving stops the stream, and a disabled
extension leaves the gallery's own error.

- `PIGALLERY2_IMAGE` picks the build under test. The default is the stock release, which has
  neither `mediaMiddleware` nor `ui.addScript`, so it tests the fallbacks; point it at a build
  with the hooks to test those. `E2E_KEEP=1` leaves the container running.
- It needs Chrome, not Playwright's Chromium: Chromium has no H.264/AAC decoders, so the
  "plays natively" tests would fail for a reason that has nothing to do with the extension.
- The test schedule never runs *Video Converting*. If it did, the videos would be converted,
  the browser would play them, and every test would pass without reaching the extension.

| File | What |
|---|---|
| `server.ts` | `init` / `cleanUp`: routes, the browser script |
| `src/hls.ts` | transcoding jobs, cache adoption, playlist and segment serving |
| `src/ffmpeg.ts` | spawning ffmpeg / ffprobe, binary resolution |
| `src/routes.ts` | the media access check (the app's hook, or the fallback) |
| `client/client.js` | the browser side, plain JS, no build step |
| `test/` | unit specs (mocha) |
| `e2e/` | the end-to-end suite: Docker stack, synthetic media, Playwright specs |

## License

MIT
