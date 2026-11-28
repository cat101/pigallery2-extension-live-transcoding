import {expect} from 'chai';
import express from 'express';
import * as http from 'node:http';
import * as path from 'node:path';
import {AddressInfo} from 'node:net';
import {addMediaRoute, MediaAuthoriser, Middleware, RouteApi} from '../src/routes';

/**
 * The fallback media check, for a pigallery2 without RESTApi mediaMiddleware.
 * With the hook, the app runs (and tests) the check itself.
 */
describe('addMediaRoute', () => {
  let server: http.Server;
  let port: number;
  let checked: string[];
  let allowed: boolean;
  let session: unknown;
  const router = express.Router();
  const gallery: MediaAuthoriser = {
    authoriseMedia: async (s: unknown, p: string) => {
      checked.push(p);
      return allowed;
    }
  };
  // the app's rawMiddleware, minus authentication (that is the app's, tested there)
  const rawOnly: RouteApi = {
    rawMiddleware: (paths, minRole, mw) => {
      router.get(paths.map(p => '/ext' + p), mw as express.RequestHandler);
      return '';
    }
  };
  const echo: Middleware = (req, res) => {
    res.json({mediaPath: req.params['mediaPath'], filename: req.params['filename']});
  };

  before(async () => {
    const app = express();
    app.use((req, res, next) => {
      (req as unknown as { session: unknown }).session = {context: session};
      next();
    });
    app.use(router);
    addMediaRoute(rawOnly, ['/hls/*mediaPath/:filename'], 1, echo, () => gallery);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>(r => server.once('listening', () => r()));
    port = (server.address() as AddressInfo).port;
  });

  after(async () => {
    await new Promise<void>(r => server.close(() => r()));
  });

  beforeEach(() => {
    checked = [];
    allowed = true;
    session = {user: {role: 1}};
  });

  const get = (p: string): Promise<{ status: number, body: string }> => new Promise((resolve, reject) => {
    http.get({host: '127.0.0.1', port, path: p, agent: false}, (res) => {
      let body = '';
      res.on('data', c => body += c);
      res.on('end', () => resolve({status: res.statusCode!, body}));
    }).on('error', reject);
  });

  it('should pass the normalized media path of a media the user may see', async () => {
    const res = await get('/ext/hls/a/b%2F%C3%A1.avi/playlist.m3u8');
    expect(res.status).to.equal(200);
    expect(JSON.parse(res.body)).to.deep.equal({mediaPath: path.join('a', 'b', 'á.avi'), filename: 'playlist.m3u8'});
    expect(checked).to.deep.equal([path.join('a', 'b', 'á.avi')]);
  });

  it('should answer 404 for a media the user may not see', async () => {
    allowed = false;
    expect((await get('/ext/hls/secret/v.avi/playlist.m3u8')).status).to.equal(404);
    expect(checked).to.deep.equal([path.join('secret', 'v.avi')]);
  });

  it('should answer 404 without a session', async () => {
    session = undefined;
    expect((await get('/ext/hls/v.avi/playlist.m3u8')).status).to.equal(404);
    expect(checked).to.deep.equal([]);
  });

  it('should answer 404 for a path that leaves the gallery folder', async () => {
    expect((await get('/ext/hls/..%2F..%2Fetc%2Fpasswd/playlist.m3u8')).status).to.equal(404);
    expect(checked).to.deep.equal([]);
  });

  it('should answer 404 when the check throws', async () => {
    const throwing = express.Router();
    addMediaRoute({rawMiddleware: (p, r, mw) => (throwing.get(p as string[], mw as express.RequestHandler), '')},
      ['/x/*mediaPath'], 1, echo, () => ({authoriseMedia: () => Promise.reject(new Error('db down'))}));
    const app = express();
    app.use((req, res, next) => {
      (req as unknown as { session: unknown }).session = {context: {}};
      next();
    });
    app.use(throwing);
    const s = app.listen(0, '127.0.0.1');
    await new Promise<void>(r => s.once('listening', () => r()));
    const status = await new Promise<number>((resolve) => http.get(
      {host: '127.0.0.1', port: (s.address() as AddressInfo).port, path: '/x/v.avi', agent: false},
      res => {
        res.resume();
        resolve(res.statusCode!);
      }));
    await new Promise<void>(r => s.close(() => r()));
    expect(status).to.equal(404);
  });

  it('should use the app\'s mediaMiddleware when it has one', () => {
    const calls: unknown[][] = [];
    const used = addMediaRoute({
      rawMiddleware: () => {
        throw new Error('not this one');
      },
      mediaMiddleware: (...args) => {
        calls.push(args);
        return '';
      }
    }, ['/hls/*mediaPath/:filename'], 1, echo, () => gallery);
    expect(used).to.equal(true);
    expect(calls).to.deep.equal([[['/hls/*mediaPath/:filename'], 1, echo]]);
  });
});
