import * as path from 'node:path';
import type {NextFunction, Request, Response} from 'express';

export type Middleware = (req: Request, res: Response, next: NextFunction) => void | Promise<void>;

/** the part of the extension's REST route the extension uses; `mediaMiddleware` is newer than pigallery2 3.8 */
export interface RouteApi {
  rawMiddleware(paths: readonly string[], minRole: number, mw: Middleware): string;
  mediaMiddleware?(paths: readonly string[], minRole: number, mw: Middleware): string;
}

export interface MediaAuthoriser {
  authoriseMedia(session: unknown, mediaPath: string): Promise<boolean>;
}

/**
 * The fallback for a pigallery2 without `mediaMiddleware`: the same steps
 * (AuthenticationMWs.normalizePathParam + authoriseMedia), run by the extension.
 * Fails closed: anything unexpected answers 404, like a media that does not exist.
 */
export const authoriseMediaPath = (gallery: () => MediaAuthoriser): Middleware =>
  async (req, res, next) => {
    try {
      const raw = req.params['mediaPath'];
      const p = path.normalize((Array.isArray(raw) ? raw.join('/') : raw) || path.sep);
      if (p === '..' || p.startsWith('..' + path.sep) || path.isAbsolute(p)) {
        res.sendStatus(404);
        return;
      }
      const session = (req as Request & { session?: { context?: unknown } }).session?.context;
      if (!session || !await gallery().authoriseMedia(session, p)) {
        res.sendStatus(404);
        return;
      }
      req.params['mediaPath'] = p;
      next();
    } catch {
      res.sendStatus(404);
    }
  };

/**
 * Registers a route about one media file (`*mediaPath` in every path): through the app's
 * `mediaMiddleware` when it has one, otherwise with the extension's own copy of the check.
 * @return whether the app's hook was used
 */
export const addMediaRoute = (api: RouteApi, paths: readonly string[], minRole: number, mw: Middleware,
                              gallery: () => MediaAuthoriser): boolean => {
  if (typeof api.mediaMiddleware === 'function') {
    api.mediaMiddleware(paths, minRole, mw);
    return true;
  }
  const check = authoriseMediaPath(gallery);
  api.rawMiddleware(paths, minRole, (req, res, next) => check(req, res, (err?: unknown) => {
    if (err) {
      next(err);
      return;
    }
    void mw(req, res, next);
  }));
  return false;
};
