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
exports.cleanUp = exports.init = void 0;
const UserDTO_1 = require("pigallery2-extension-kit/lib/common/entities/UserDTO");
const path = __importStar(require("node:path"));
const ffmpeg_1 = require("./src/ffmpeg");
const hls_1 = require("./src/hls");
const routes_1 = require("./src/routes");
let transcoder = null;
const HLS_JS = require.resolve('hls.js/dist/hls.min.js');
const CLIENT_JS = path.join(__dirname, 'client', 'client.js');
const sendScript = (file) => (req, res) => {
    res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
    res.sendFile(file, { maxAge: '1h' });
};
const init = async (ext) => {
    transcoder = new hls_1.HLSTranscoder({
        folders: ext.paths,
        ffmpeg: new ffmpeg_1.FFmpeg((0, ffmpeg_1.resolveFFmpegPaths)(ext.paths.Root)),
        logger: ext.Logger
    });
    const t = transcoder;
    // playlist.m3u8, init.mp4 and segment_NNN.m4s of a media, for whoever may see that media
    const viaHook = (0, routes_1.addMediaRoute)(ext.RESTApi.get, ['/hls/*mediaPath/:filename'], UserDTO_1.UserRoles.LimitedGuest, (req, res, next) => t.serve(req, res, next), () => ext._app.objectManagers.GalleryManager);
    if (!viaHook) {
        ext.Logger.warn('[HLS] this PiGallery2 has no RESTApi mediaMiddleware: ' +
            'the extension checks media access itself');
    }
    // the browser side: loaded on every page, it only acts when a video fails to play
    ext.RESTApi.get.rawMiddleware(['/client.js'], null, sendScript(CLIENT_JS));
    ext.RESTApi.get.rawMiddleware(['/hls.min.js'], null, sendScript(HLS_JS));
    const ui = ext.ui;
    if (typeof ui.addScript === 'function') {
        ui.addScript('/client.js');
    }
    else {
        ext.Logger.warn('[HLS] this PiGallery2 can not load extension scripts (ui.addScript). ' +
            'Add the loader of the README to Settings → Server → Custom HTML head to play videos.');
    }
};
exports.init = init;
const cleanUp = async () => {
    transcoder?.killAllJobs();
    transcoder = null;
};
exports.cleanUp = cleanUp;
