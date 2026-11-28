/*
 * Browser side of pigallery2-extension-live-transcoding.
 *
 * Loaded on every page (ui.addScript). It does nothing until a video fails to
 * play: when the lightbox's <source> of a format in
 * Media.Video.supportedFormatsWithTranscoding fires `error`, it takes the
 * video over and plays the extension's HLS stream with hls.js (loaded on first
 * use), or with the browser's native HLS (Safari on iOS). If that fails too,
 * it hands the error back to the gallery, which shows its usual message.
 *
 * Live transcoding therefore engages on a decode failure, not on the file
 * extension: a listed format the browser happens to play never reaches it.
 *
 * Plain ES2018, no build step. The helpers are exported for the unit tests.
 */
(function () {
  'use strict';

  var CONTENT = '/gallery/content/';
  var BEST_FIT = '/bestFit';
  var GIVE_UP = 'liveTranscodingGaveUp';

  /** the URI-encoded media path of a lightbox video url (`…/gallery/content/<path>/bestFit`), or null */
  function mediaPathOf(src, baseURI) {
    var url;
    try {
      url = new URL(src, baseURI);
    } catch (e) {
      return null;
    }
    var p = url.pathname;
    var i = p.indexOf(CONTENT);
    if (i < 0 || p.length <= i + CONTENT.length + BEST_FIT.length || p.slice(-BEST_FIT.length) !== BEST_FIT) {
      return null;
    }
    return p.substring(i + CONTENT.length, p.length - BEST_FIT.length);
  }

  /** whether the gallery lists the format of the (URI-encoded) media path as one needing transcoding */
  function needsTranscoding(mediaPath, formats) {
    var lower;
    try {
      lower = decodeURIComponent(mediaPath).toLowerCase();
    } catch (e) {
      return false;
    }
    return (formats || []).some(function (f) {
      return lower.endsWith('.' + String(f).toLowerCase());
    });
  }

  /** the playlist url of a media; `base` is the extension's api url, ending in '/' */
  function playlistUrl(base, mediaPath) {
    return base + 'hls/' + mediaPath + '/playlist.m3u8';
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {mediaPathOf: mediaPathOf, needsTranscoding: needsTranscoding, playlistUrl: playlistUrl};
  }
  // once per page: ui.addScript and a hand-added loader in Custom HTML head may both load it
  if (typeof document === 'undefined' || !document.currentScript || window.pigallery2LiveTranscoding) {
    return;
  }
  window.pigallery2LiveTranscoding = true;

  var base = document.currentScript.src.replace(/client\.js([?#].*)?$/, '');
  var formats = (window.ServerInject && window.ServerInject.ConfigInject &&
    window.ServerInject.ConfigInject.Media.Video.supportedFormatsWithTranscoding) || [];
  var players = new Map(); // video element -> {mediaPath, hls, observer}
  var hlsLoading = null;

  function loadHls() {
    if (!hlsLoading) {
      hlsLoading = new Promise(function (resolve, reject) {
        if (window.Hls) {
          return resolve(window.Hls);
        }
        var s = document.createElement('script');
        s.src = base + 'hls.min.js';
        s.onload = function () {
          resolve(window.Hls);
        };
        s.onerror = function () {
          hlsLoading = null;
          reject(new Error('could not load hls.js'));
        };
        document.head.appendChild(s);
      });
    }
    return hlsLoading;
  }

  function detach(video) {
    var state = players.get(video);
    if (!state) {
      return;
    }
    players.delete(video);
    state.observer.disconnect();
    if (state.hls) {
      state.hls.destroy();
    } else if (state.nativeSrc && video.getAttribute('src') === state.nativeSrc) {
      video.removeAttribute('src');
      video.load();
    }
  }

  // hand the error back to the gallery: it shows its "can not play" state
  function giveUp(video, source) {
    detach(video);
    source.dataset[GIVE_UP] = '1';
    source.dispatchEvent(new Event('error'));
    delete source.dataset[GIVE_UP];
  }

  // stop when the gallery moves on: another media in the same element, or the element is gone
  function watch(video, source) {
    var observer = new MutationObserver(function () {
      var state = players.get(video);
      if (state && (!video.isConnected || mediaPathOf(source.src, document.baseURI) !== state.mediaPath)) {
        detach(video);
      }
    });
    observer.observe(source, {attributes: true, attributeFilter: ['src']});
    if (video.parentNode) {
      observer.observe(video.parentNode, {childList: true});
    }
    return observer;
  }

  function attach(video, source, mediaPath) {
    var current = players.get(video);
    if (current && current.mediaPath === mediaPath) {
      return; // the error fired twice
    }
    detach(video);
    var state = {mediaPath: mediaPath, hls: null, nativeSrc: null, observer: watch(video, source)};
    players.set(video, state);
    var url = playlistUrl(base, mediaPath);

    loadHls().then(function (Hls) {
      if (players.get(video) !== state) {
        return; // the user moved on while hls.js loaded
      }
      if (Hls && Hls.isSupported()) {
        // startPosition: 0 starts at the beginning of the timeline whatever the
        // fMP4 tfdt offset is. fragLoadingTimeOut must exceed the server's
        // segment wait (30 s): the server holds a request open while FFmpeg
        // writes the next segment, and the hls.js default (20 s) aborts it.
        var hls = new Hls({maxBufferLength: 30, maxMaxBufferLength: 60, startPosition: 0, fragLoadingTimeOut: 60000});
        state.hls = hls;
        // attachMedia must come before loadSource
        hls.attachMedia(video);
        hls.loadSource(url);
        hls.on(Hls.Events.MANIFEST_PARSED, function () {
          video.play().catch(function () {
            // autoplay blocked: the controls still work
          });
        });
        hls.on(Hls.Events.ERROR, function (event, data) {
          if (data && data.fatal) {
            giveUp(video, source);
          }
        });
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        // Safari without Media Source Extensions (iOS): native HLS
        state.nativeSrc = url;
        video.src = url;
        video.play().catch(function () {
          // autoplay blocked
        });
      } else {
        giveUp(video, source);
      }
    }, function () {
      giveUp(video, source);
    });
  }

  // Capture phase on the document: it runs before the gallery's own (error) handler
  // on the <source>, which stopImmediatePropagation() then keeps from running.
  document.addEventListener('error', function (e) {
    var source = e.target;
    if (!(source instanceof HTMLSourceElement) || source.dataset[GIVE_UP]) {
      return;
    }
    var video = source.parentElement;
    if (!(video instanceof HTMLVideoElement)) {
      return;
    }
    var mediaPath = mediaPathOf(source.src, document.baseURI);
    if (!mediaPath || !needsTranscoding(mediaPath, formats)) {
      return;
    }
    e.stopImmediatePropagation();
    attach(video, source, mediaPath);
  }, true);
})();
