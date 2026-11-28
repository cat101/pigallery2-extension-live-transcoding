import {expect} from 'chai';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const client = require('../client/client.js') as {
  mediaPathOf(src: string, baseURI: string): string | null;
  needsTranscoding(mediaPath: string, formats: string[]): boolean;
  playlistUrl(base: string, mediaPath: string): string;
};

describe('client helpers', () => {
  const base = 'https://gallery.example/';

  it('should read the media path of a lightbox video url', () => {
    expect(client.mediaPathOf('/pgapi/gallery/content/Trips/2001/clip.rm/bestFit', base))
      .to.equal('Trips/2001/clip.rm');
    // under a url base, kept URI-encoded
    expect(client.mediaPathOf('https://h/photos/pgapi/gallery/content/Z%C3%BCrich/a%20b.avi/bestFit', base))
      .to.equal('Z%C3%BCrich/a%20b.avi');
  });

  it('should ignore every other url', () => {
    for (const src of ['/pgapi/gallery/content/a.mp4', '/pgapi/gallery/content/bestFit',
      '/pgapi/gallery/content/a.mp4/thumbnail', '/other/a.rm/bestFit', 'blob:https://h/1234', '']) {
      expect(client.mediaPathOf(src, base), src).to.equal(null);
    }
  });

  it('should only take over the formats the gallery lists', () => {
    const formats = ['avi', 'rm', 'MKV'];
    expect(client.needsTranscoding('Z%C3%BCrich/CLIP.AVI', formats)).to.equal(true);
    expect(client.needsTranscoding('a.mkv', formats)).to.equal(true);
    expect(client.needsTranscoding('a.mp4', formats)).to.equal(false);
    expect(client.needsTranscoding('avi', formats)).to.equal(false);
    expect(client.needsTranscoding('%E0%A4%A.avi', formats), 'malformed encoding').to.equal(false);
    expect(client.needsTranscoding('a.avi', undefined!)).to.equal(false);
  });

  it('should build the playlist url under the extension api', () => {
    expect(client.playlistUrl('https://h/pgapi/extension/pigallery2-extension-live-transcoding/', 'a%20b/c.rm'))
      .to.equal('https://h/pgapi/extension/pigallery2-extension-live-transcoding/hls/a%20b/c.rm/playlist.m3u8');
  });
});
