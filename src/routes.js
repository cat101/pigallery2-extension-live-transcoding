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
exports.addMediaRoute = exports.authoriseMediaPath = void 0;
const path = __importStar(require("node:path"));
/**
 * The fallback for a pigallery2 without `mediaMiddleware`: the same steps
 * (AuthenticationMWs.normalizePathParam + authoriseMedia), run by the extension.
 * Fails closed: anything unexpected answers 404, like a media that does not exist.
 */
const authoriseMediaPath = (gallery) => async (req, res, next) => {
    try {
        const raw = req.params['mediaPath'];
        const p = path.normalize((Array.isArray(raw) ? raw.join('/') : raw) || path.sep);
        if (p === '..' || p.startsWith('..' + path.sep) || path.isAbsolute(p)) {
            res.sendStatus(404);
            return;
        }
        const session = req.session?.context;
        if (!session || !await gallery().authoriseMedia(session, p)) {
            res.sendStatus(404);
            return;
        }
        req.params['mediaPath'] = p;
        next();
    }
    catch {
        res.sendStatus(404);
    }
};
exports.authoriseMediaPath = authoriseMediaPath;
/**
 * Registers a route about one media file (`*mediaPath` in every path): through the app's
 * `mediaMiddleware` when it has one, otherwise with the extension's own copy of the check.
 * @return whether the app's hook was used
 */
const addMediaRoute = (api, paths, minRole, mw, gallery) => {
    if (typeof api.mediaMiddleware === 'function') {
        api.mediaMiddleware(paths, minRole, mw);
        return true;
    }
    const check = (0, exports.authoriseMediaPath)(gallery);
    api.rawMiddleware(paths, minRole, (req, res, next) => check(req, res, (err) => {
        if (err) {
            next(err);
            return;
        }
        void mw(req, res, next);
    }));
    return false;
};
exports.addMediaRoute = addMediaRoute;
