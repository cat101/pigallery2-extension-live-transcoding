// Types only (erased on compile), see https://bpatrik.github.io/pigallery2/development/extensions/
import type {IExtensionObject} from 'pigallery2-extension-kit';
import {UserRoles} from 'pigallery2-extension-kit/lib/common/entities/UserDTO';
import * as path from 'node:path';
import type {Request, Response} from 'express';
import {FFmpeg, resolveFFmpegPaths} from './src/ffmpeg';
import {HLSTranscoder} from './src/hls';
import {addMediaRoute, MediaAuthoriser, RouteApi} from './src/routes';

let transcoder: HLSTranscoder | null = null;

const HLS_JS = require.resolve('hls.js/dist/hls.min.js');
const CLIENT_JS = path.join(__dirname, 'client', 'client.js');

const sendScript = (file: string) => (req: Request, res: Response): void => {
  res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
  res.sendFile(file, {maxAge: '1h'});
};

export const init = async (ext: IExtensionObject<void>): Promise<void> => {
  transcoder = new HLSTranscoder({
    folders: ext.paths,
    ffmpeg: new FFmpeg(resolveFFmpegPaths(ext.paths.Root)),
    logger: ext.Logger
  });
  const t = transcoder;

  // playlist.m3u8, init.mp4 and segment_NNN.m4s of a media, for whoever may see that media
  const viaHook = addMediaRoute(ext.RESTApi.get as unknown as RouteApi, ['/hls/*mediaPath/:filename'],
    UserRoles.LimitedGuest, (req, res, next) => t.serve(req, res, next),
    () => ext._app.objectManagers.GalleryManager as unknown as MediaAuthoriser);
  if (!viaHook) {
    ext.Logger.warn('[HLS] this PiGallery2 has no RESTApi mediaMiddleware: ' +
      'the extension checks media access itself');
  }

  // the browser side: loaded on every page, it only acts when a video fails to play
  ext.RESTApi.get.rawMiddleware(['/client.js'], null!, sendScript(CLIENT_JS));
  ext.RESTApi.get.rawMiddleware(['/hls.min.js'], null!, sendScript(HLS_JS));
  const ui = ext.ui as typeof ext.ui & { addScript?: (apiPath: string) => void };
  if (typeof ui.addScript === 'function') {
    ui.addScript('/client.js');
  } else {
    ext.Logger.warn('[HLS] this PiGallery2 can not load extension scripts (ui.addScript). ' +
      'Add the loader of the README to Settings → Server → Custom HTML head to play videos.');
  }
};

export const cleanUp = async (): Promise<void> => {
  transcoder?.killAllJobs();
  transcoder = null;
};
