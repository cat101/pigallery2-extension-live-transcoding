import {expect, Page, test} from '@playwright/test';
import {EXT_API, serverLog, startStack} from './stack';

/**
 * Live transcoding end to end: the lightbox, the browser script, the routes and
 * a real FFmpeg. Assertions read the <video> element's own state (currentTime,
 * duration, readyState), never pixels: a decoded frame proves nothing a stalled
 * one does not.
 */
const nowIso = () => new Date().toISOString();

const openLightbox = (page: Page, file: string) =>
  page.goto(`/gallery/video?p=${encodeURIComponent(file)}`);

const videoProp = (page: Page, prop: string) =>
  page.evaluate((p) => {
    const v = document.querySelector('app-gallery-lightbox video') as HTMLVideoElement | null;
    return v ? (v as unknown as Record<string, unknown>)[p] : null;
  }, prop);

const playlistUrl = (file: string) => `${EXT_API}/hls/video/${encodeURIComponent(file)}/playlist.m3u8`;

const playlistFacts = (body: string) => {
  const target = /#EXT-X-TARGETDURATION:([0-9.]+)/.exec(body);
  return {
    targetDuration: target ? parseFloat(target[1]) : 0,
    extinfs: [...body.matchAll(/#EXTINF:\s*([0-9.]+)/g)].map((m) => parseFloat(m[1])),
    segments: body.split('\n').filter((l) => l.trim().endsWith('.m4s')),
  };
};

test.describe('live transcoding', () => {
  test('an mkv the browser can demux plays natively, without the extension', async ({page}) => {
    // .mkv is in supportedFormatsWithTranscoding, yet Chrome plays h264/aac in
    // Matroska. The extension engages on a decode failure, not on the list.
    const hls: string[] = [];
    page.on('request', (r) => r.url().includes('playlist.m3u8') && hls.push(r.url()));
    await openLightbox(page, 'mkv-native.mkv');
    await expect.poll(() => videoProp(page, 'currentTime'), {timeout: 30_000}).toBeGreaterThan(0);
    expect(hls).toEqual([]);
  });

  test('a natively supported mp4 plays with no HLS request', async ({page}) => {
    const hls: string[] = [];
    page.on('request', (r) => /playlist\.m3u8|segment_\d+\.m4s/.test(r.url()) && hls.push(r.url()));
    await openLightbox(page, 'native.mp4');
    await expect.poll(() => videoProp(page, 'currentTime'), {timeout: 30_000}).toBeGreaterThan(0);
    expect(hls).toEqual([]);
  });

  test('an MPEG-TS is stream-copied into a playable stream', async ({page}) => {
    // TS carries AAC in ADTS framing, which fMP4 can not hold: without
    // -bsf:a aac_adtstoasc FFmpeg died after five frames.
    const since = nowIso();
    const playlist = page.waitForResponse((r) => r.url().includes('playlist.m3u8'));
    await openLightbox(page, 'transmux-ts.ts');
    const res = await playlist;
    const facts = playlistFacts(await res.text());
    expect(res.status()).toBe(200);
    expect(serverLog(since)).toMatch(/-vcodec\s+copy/);
    expect(facts.targetDuration, 'TARGETDURATION must declare real media').toBeGreaterThan(0);
    expect(facts.extinfs.some((d) => d > 0), 'no segment declares a duration').toBe(true);
    // an FFmpeg failure is logged a beat after the response: give it time, or
    // the absence below passes on nothing
    await page.waitForTimeout(3_000);
    expect(serverLog(since)).not.toMatch(/FFmpeg error for .*transmux-ts\.ts/);
    expect(serverLog(since), 'the re-encode fallback fired').not.toMatch(/stream copy failed for .*transmux-ts\.ts/);
    await expect.poll(() => videoProp(page, 'currentTime'), {timeout: 30_000}).toBeGreaterThan(0);
  });

  test('an AVI is stream-copied into a playable stream, and served from cache next time', async ({page}) => {
    // AVI has no per-packet timestamps; with -c copy the muxer had no durations:
    // #EXTINF:0.000000 and a spinner forever. -fflags +genpts rebuilds them.
    const since = nowIso();
    const playlist = page.waitForResponse((r) => r.url().includes('playlist.m3u8'));
    await openLightbox(page, 'transmux.avi');
    const res = await playlist;
    const facts = playlistFacts(await res.text());
    expect(res.status()).toBe(200);
    expect(serverLog(since)).toMatch(/-vcodec\s+copy/);
    expect(facts.targetDuration).toBeGreaterThan(0);
    expect(facts.extinfs.some((d) => d > 0)).toBe(true);
    expect(facts.segments.length).toBeGreaterThan(0);
    await expect.poll(() => videoProp(page, 'currentTime'), {timeout: 30_000}).toBeGreaterThan(0);

    // a good transcode is adopted from the cache, not run again
    await page.waitForTimeout(3_000);
    const sinceCached = nowIso();
    const again = await page.request.get(playlistUrl('transmux.avi'));
    expect(again.status()).toBe(200);
    expect(playlistFacts(await again.text()).targetDuration).toBeGreaterThan(0);
    expect(serverLog(sinceCached), 'a cached transcode was run again').not.toMatch(/\[HLS\] FFmpeg started/);
  });

  test('an mpeg4 AVI is re-encoded with libx264 and forced keyframes', async ({page}) => {
    const since = nowIso();
    const playlist = page.waitForResponse((r) => r.url().includes('playlist.m3u8'));
    await openLightbox(page, 'reencode.avi');
    expect((await playlist).status()).toBe(200);
    await expect.poll(() => videoProp(page, 'currentTime'), {timeout: 60_000}).toBeGreaterThan(0);
    const cmd = serverLog(since).split('\n').find((l) => l.includes('[HLS] FFmpeg started'));
    expect(cmd).toMatch(/libx264/);
    // without forced IDR frames segments follow the source's keyframes and
    // TARGETDURATION silently doubles
    expect(cmd).toMatch(/force_key_frames/);
  });

  test('the timeline grows while re-encoding, and ends', async ({page}) => {
    const bodies: string[] = [];
    page.on('response', async (r) => {
      if (r.url().includes('playlist.m3u8')) {
        try {
          bodies.push(await r.text());
        } catch {
          // navigated away
        }
      }
    });
    await openLightbox(page, 'long-reencode.avi');
    await expect.poll(() => videoProp(page, 'currentTime'), {timeout: 90_000}).toBeGreaterThan(0);
    const first = await videoProp(page, 'duration') as number;
    await expect.poll(() => videoProp(page, 'duration'), {timeout: 120_000}).toBeGreaterThan(first + 5);
    await expect.poll(() => videoProp(page, 'duration'), {timeout: 120_000}).toBeGreaterThan(45);
    const counts = bodies.map((b) => b.split('\n').filter((l) => l.trim() && !l.startsWith('#')).length);
    expect(counts.length, 'hls.js fetched the playlist once').toBeGreaterThan(1);
    expect(Math.max(...counts)).toBeGreaterThan(counts[0]);
    expect(bodies.some((b) => b.includes('#EXT-X-ENDLIST'))).toBe(true);
  });

  test('the seek bar starts at 0, not mid-stream', async ({page}) => {
    await openLightbox(page, 'reencode.avi');
    await expect.poll(() => videoProp(page, 'readyState'), {timeout: 60_000}).toBeGreaterThanOrEqual(3);
    const t = await videoProp(page, 'currentTime') as number;
    const d = await videoProp(page, 'duration') as number;
    expect(t).toBeLessThan(Math.max(2, d * 0.1));
  });

  test('plays on the first open, with one player', async ({page}) => {
    // the gallery's own error handler must not run, and a re-fired error must not attach a second player
    const manifests: string[] = [];
    page.on('request', (r) => r.url().includes('playlist.m3u8') && manifests.push(r.url()));
    await openLightbox(page, 'reencode.avi');
    await expect.poll(() => videoProp(page, 'currentTime'), {timeout: 60_000}).toBeGreaterThan(0);
    expect(new Set(manifests).size).toBe(1);
    expect(await page.evaluate(() => document.querySelectorAll('script[src*="hls.min.js"]').length)).toBe(1);
  });

  test('leaving the lightbox stops segment traffic', async ({page}) => {
    await openLightbox(page, 'long-reencode.avi');
    await expect.poll(() => videoProp(page, 'currentTime'), {timeout: 90_000}).toBeGreaterThan(0);
    let after = 0;
    page.on('request', (r) => /segment_\d+\.m4s/.test(r.url()) && after++);
    await page.goto('/gallery/');
    await expect(page.locator('app-gallery-directory, app-gallery-grid-photo').first()).toBeVisible();
    after = 0;
    await page.waitForTimeout(6_000);
    expect(after, 'segments still streaming after leaving the lightbox').toBe(0);
  });

  test('a file outside the gallery and an unknown file name answer 404', async ({page}) => {
    // refused either way: the app's mediaMiddleware answers 400 like its own media urls, the fallback 404
    expect([400, 404]).toContain((await page.request.get(`${EXT_API}/hls/..%2F..%2Fetc%2Fpasswd/playlist.m3u8`)).status());
    expect((await page.request.get(`${EXT_API}/hls/video/missing.avi/playlist.m3u8`)).status()).toBe(404);
    expect((await page.request.get(`${EXT_API}/hls/video/reencode.avi/x.mp4`)).status()).toBe(404);
  });
});

test.describe('extension disabled', () => {
  test.beforeAll(() => startStack(false));
  test.afterAll(() => startStack(true));

  test('its routes 404, and the gallery shows its own error', async ({page}) => {
    const hls: string[] = [];
    page.on('request', (r) => r.url().includes('playlist.m3u8') && hls.push(r.url()));
    expect((await page.request.get(playlistUrl('reencode.avi'))).status()).toBe(404);
    await openLightbox(page, 'reencode.avi');
    await page.waitForTimeout(5_000);
    expect(hls).toEqual([]);
    expect(await videoProp(page, 'currentTime')).toBeFalsy();
  });
});
