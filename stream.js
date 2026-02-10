/*
  js/stream.js — Emambya Radio lightweight stream player
  - Purpose: provide a small, accessible API to control the site's live stream,
    handle multiple stream fallbacks, fetch "now playing" metadata and emit
    events so pages (index.html, listen.html) can stay in sync.
  - No external dependencies required. If Hls.js is loaded on the page, this
    module will use it automatically for HLS playback.

  Usage (example):
    EmambyaStream.init({
      audioSelector: '#audio',            // required
      playButton: '#playBtn',             // optional
      volumeControl: '#volume',           // optional
      streamLabel: '#stream-label',       // optional (home) or '#streamLabel' (listen.html)
      nowPlayingUrl: '/status.json',      // optional metadata endpoint (Icecast/SHOUTcast compatible)
      streams: [                          // preferred -> fallback
        ' https://asiimwe-cedrick.mixlr.com/events/4825392',
        ' https://asiimwe-cedrick.mixlr.com/events/4825392'
      ],
      autoPlay: false                      // start paused
    });

  Features:
  - Play/pause, volume control, retries and fallback URLs
  - Now-playing polling with exponential backoff
  - DOM updates for common IDs used in site templates
  - Event emitter: 'play','pause','error','nowplaying','status'
  - Exposed as window.EmambyaStream and window.__EMAMBYA.stream

  NOTE: Replace placeholder stream URLs with your real Icecast/HLS endpoints.
*/

;(function (global) {
  'use strict';

  const DEFAULTS = {
    streams: [],
    autoPlay: false,
    nowPlayingUrl: null,
    nowPlayingInterval: 15000,
    retryDelay: 2500,
    maxRetries: 3,
    userAgentTest: true // attempt HEAD/GET to validate stream before switching
  };

  // Minimal event emitter
  function Emitter() {
    this._events = Object.create(null);
  }
  Emitter.prototype.on = function (name, cb) {
    (this._events[name] = this._events[name] || []).push(cb);
    return this;
  };
  Emitter.prototype.off = function (name, cb) {
    if (!this._events[name]) return this;
    this._events[name] = this._events[name].filter(f => f !== cb);
    return this;
  };
  Emitter.prototype.emit = function (name, ...args) {
    (this._events[name] || []).forEach(cb => {
      try { cb.apply(null, args); } catch (err) { console.error(err); }
    });
    return this;
  };

  // Utility helpers
  const $ = sel => (typeof sel === 'string' ? document.querySelector(sel) : sel);
  const now = () => Date.now();

  // Basic stream tester — tries a HEAD then a small ranged GET if supported.
  async function probeUrl(url, timeout = 3000) {
    // CORS can block these probes; treat failure as "unknown" rather than definitive
    try {
      const controller = new AbortController();
      const id = setTimeout(() => controller.abort(), timeout);
      // Try HEAD first
      let r = await fetch(url, { method: 'HEAD', mode: 'cors', signal: controller.signal });
      clearTimeout(id);
      if (r && r.ok) return true;
    } catch (e) {
      // fallthrough — try GET range
    }

    // As a second attempt try a small GET (may be blocked by CORS or stream server)
    try {
      const controller = new AbortController();
      const id = setTimeout(() => controller.abort(), timeout);
      const r = await fetch(url, { method: 'GET', mode: 'cors', signal: controller.signal, headers: { Range: 'bytes=0-1023' } });
      clearTimeout(id);
      return r && (r.status === 200 || r.status === 206);
    } catch (err) {
      return null; // unknown (likely blocked)
    }
  }

  function isHls(url) {
    return /\.m3u8($|\?|#)/i.test(url);
  }

  // Main class
  function StreamPlayer(options = {}) {
    this.opts = Object.assign({}, DEFAULTS, options || {});
    this.emitter = new Emitter();
    this.audio = $(this.opts.audioSelector) || null;
    if (!this.audio) throw new Error('audio element not found — provide audioSelector');

    this.playBtn = $(this.opts.playButton) || null;
    this.volumeControl = $(this.opts.volumeControl) || null;
    this.streamLabel = $(this.opts.streamLabel) || null; // DOM element showing stream URL
    this.npTitle = $(this.opts.nowPlayingTitle || '#np-title') || null;
    this.npSub = $(this.opts.nowPlayingSub || '#np-sub') || null;
    this._streams = Array.from(this.opts.streams || []);
    this._current = -1;
    this._retryCount = 0;
    this._isPlaying = false;
    this._nowPlayingTimer = null;
    this._lastNP = null;
    this._hls = null; // if Hls.js is present and used

    // Bind
    this._onAudioError = this._onAudioError.bind(this);
    this._onAudioPlay = this._onAudioPlay.bind(this);
    this._onAudioPause = this._onAudioPause.bind(this);
    this._onVisibility = this._onVisibility.bind(this);

    this._attach();
  }

  StreamPlayer.prototype = Object.create(Emitter.prototype);
  Object.assign(StreamPlayer.prototype, {
    _attach: function () {
      const a = this.audio;
      a.addEventListener('error', this._onAudioError);
      a.addEventListener('play', this._onAudioPlay);
      a.addEventListener('pause', this._onAudioPause);

      if (this.playBtn) this.playBtn.addEventListener('click', () => this.toggle());
      if (this.volumeControl) this.volumeControl.addEventListener('input', e => this.setVolume(e.target.value));

      // restore volume from localStorage (non-sensitive)
      try {
        const v = localStorage.getItem('emambya_volume');
        if (v !== null) this.setVolume(Number(v));
      } catch (e) { /* ignore */ }

      // pause when tab hidden (optional behaviour)
      document.addEventListener('visibilitychange', this._onVisibility);

      // auto-init stream label if present
      if (this.streamLabel && this._streams[0]) this.streamLabel.textContent = this._streams[0];

      if (this.opts.autoPlay) setTimeout(() => this.play(), 120);

      // start now-playing polling if configured
      if (this.opts.nowPlayingUrl) this._startNowPlaying();
    },

    _onVisibility: function () {
      if (document.hidden && this._isPlaying) {
        // do nothing (we avoid auto-pausing to respect live play). Could throttle metadata instead.
      }
    },

    _onAudioError: function (ev) {
      const code = (this.audio && this.audio.error && this.audio.error.code) || 'unknown';
      this.emitter.emit('error', { code, ev });
      this._tryFallback();
    },

    _onAudioPlay: function () {
      this._isPlaying = true;
      this._retryCount = 0;
      if (this.playBtn) this.playBtn.textContent = '⏸ Pause';
      this.emitter.emit('play');
    },

    _onAudioPause: function () {
      this._isPlaying = false;
      if (this.playBtn) this.playBtn.textContent = '▶ Play';
      this.emitter.emit('pause');
    },

    _startNowPlaying: function () {
      const poll = async () => {
        try {
          const res = await fetch(this.opts.nowPlayingUrl, { cache: 'no-store' });
          if (!res.ok) throw new Error('NP fetch failed');
          const data = await res.json();
          this._handleNowPlaying(data);
          this._scheduleNP(this.opts.nowPlayingInterval);
        } catch (err) {
          // backoff on error
          this._scheduleNP(Math.min(60000, (this._nowPlayingBackoff || 1) * 2 * 1000));
          this._nowPlayingBackoff = (this._nowPlayingBackoff || 1) + 1;
          this.emitter.emit('status', { type: 'nowplaying-error', error: err });
        }
      };
      poll();
    },

    _scheduleNP: function (ms) {
      clearTimeout(this._nowPlayingTimer);
      this._nowPlayingTimer = setTimeout(() => this._startNowPlaying(), ms);
    },

    _handleNowPlaying: function (data) {
      /* Expected common shapes:
         - Icecast: { icestats: { source: { title: 'Artist - Track', ... } } }
         - SHOUTcast v2: { songtitle: 'Artist - Track', ... }
         - Custom JSON: { now_playing: { song: 'Artist - Track', artist: '...', title: '...' } }
      */
      let title = null, subtitle = null;
      if (!data) return;

      // Icecast (some deployments return top-level icestats or root.source)
      if (data.icestats && data.icestats.source) {
        const src = data.icestats.source;
        title = src.title || src.song || null;
        subtitle = src.artist || src.listeners || null;
      }

      // SHOUTcast / simple
      if (!title && data.songtitle) title = data.songtitle;

      // Libre/custom
      if (!title && data.now_playing && data.now_playing.song) title = data.now_playing.song;
      if (!subtitle && data.now_playing && data.now_playing.artist) subtitle = data.now_playing.artist;

      // Generic object with `title`/`artist`
      if (!title && data.title) title = data.title;
      if (!subtitle && data.artist) subtitle = data.artist;

      const np = { title: title || '—', subtitle: subtitle || '' };
      // Only emit/update when changed
      const json = JSON.stringify(np);
      if (json !== this._lastNP) {
        this._lastNP = json;
        this._updateNowPlayingDom(np);
        this.emitter.emit('nowplaying', np);
      }
    },

    _updateNowPlayingDom: function (np) {
      if (this.npTitle) this.npTitle.textContent = np.title || '—';
      if (this.npSub) this.npSub.textContent = np.subtitle || '';
      // Accessible live region
      const live = document.getElementById('np-announcer');
      if (live) live.textContent = `Now playing: ${np.title} ${np.subtitle || ''}`;
    },

    _tryFallback: async function () {
      this._retryCount = (this._retryCount || 0) + 1;
      if (this._retryCount > this.opts.maxRetries) {
        this.emitter.emit('status', { type: 'offline' });
        return;
      }

      // Try next stream in the list
      const next = (this._current + 1) % Math.max(1, this._streams.length);
      if (next === this._current) return; // nothing to try

      await this._setStreamIndex(next, { probe: true });
      // attempt to play after short delay
      setTimeout(() => { try { this.play(); } catch (e) { /* ignore */ } }, this.opts.retryDelay);
    },

    _setStreamIndex: async function (idx, opts = {}) {
      if (!Array.isArray(this._streams) || !this._streams.length) return false;
      if (idx < 0 || idx >= this._streams.length) return false;
      const url = this._streams[idx];

      // Optional probe to reduce noisy errors
      if (opts.probe && this.opts.userAgentTest) {
        const ok = await probeUrl(url);
        if (ok === false) {
          this.emitter.emit('status', { type: 'probe-fail', url });
          return false;
        }
      }

      this._current = idx;

      // If HLS and hls.js is available, use it
      if (isHls(url) && global.Hls && Hls.isSupported && Hls.isSupported()) {
        try {
          if (this._hls) { this._hls.destroy(); this._hls = null; }
          this._hls = new Hls();
          this._hls.loadSource(url);
          this._hls.attachMedia(this.audio);
          this.emitter.emit('status', { type: 'hls-attached', url });
        } catch (err) {
          console.warn('HLS attach failed, falling back to direct src', err);
          this.audio.src = url;
        }
      } else {
        // Standard audio.src assignment
        try {
          // revoke previous object URL if any
          if (this._objectUrl) { URL.revokeObjectURL(this._objectUrl); this._objectUrl = null; }
          this.audio.src = url;
        } catch (err) {
          console.warn('Could not set audio.src', err);
        }
      }

      if (this.streamLabel) this.streamLabel.textContent = url;
      this.emitter.emit('status', { type: 'stream-changed', url, index: idx });
      return true;
    },

    load: async function (streams) {
      this._streams = Array.isArray(streams) ? streams.slice() : [String(streams)];
      this._current = -1;
      // set first available
      for (let i = 0; i < this._streams.length; i++) {
        const ok = await this._setStreamIndex(i, { probe: true });
        if (ok) return true;
      }
      return false;
    },

    play: async function () {
      // Ensure there's a source
      if (this._current < 0 && this._streams.length) await this._setStreamIndex(0, { probe: true });
      try {
        await this.audio.play();
        // success handled in play event
        return true;
      } catch (err) {
        // autoplay or CORS may prevent playing; emit and fallback to opening externally
        this.emitter.emit('error', { type: 'playback-failed', error: err });
        return false;
      }
    },

    pause: function () {
      try { this.audio.pause(); } catch (e) { /* ignore */ }
    },

    toggle: function () {
      return this._isPlaying ? this.pause() : this.play();
    },

    setVolume: function (v) {
      const n = Number(v);
      if (!Number.isFinite(n)) return;
      this.audio.volume = Math.max(0, Math.min(1, n));
      try { localStorage.setItem('emambya_volume', String(this.audio.volume)); } catch (e) { /* ignore */ }
      this.emitter.emit('volume', this.audio.volume);
    },

    getVolume: function () { return this.audio.volume; },

    getCurrentStream: function () { return this._streams[this._current] || null; },

    stopNowPlaying: function () { clearTimeout(this._nowPlayingTimer); this._nowPlayingTimer = null; },

    fetchNowPlayingOnce: async function () {
      if (!this.opts.nowPlayingUrl) return null;
      try {
        const res = await fetch(this.opts.nowPlayingUrl, { cache: 'no-store' });
        if (!res.ok) throw new Error('NP fetch failed');
        const data = await res.json();
        this._handleNowPlaying(data);
        return data;
      } catch (err) {
        this.emitter.emit('status', { type: 'nowplaying-error', error: err });
        return null;
      }
    },

    destroy: function () {
      this.stopNowPlaying();
      this.pause();
      if (this._hls && this._hls.destroy) this._hls.destroy();
      this.audio.removeAttribute('src');
      this.audio.load();
      document.removeEventListener('visibilitychange', this._onVisibility);
      if (this.playBtn) this.playBtn.removeEventListener('click', () => this.toggle());
      if (this.volumeControl) this.volumeControl.removeEventListener('input', e => this.setVolume(e.target.value));
      this._events = {};
    }
  });

  // Public singleton for convenience
  const EmambyaStream = {
    _player: null,

    init: function (opts) {
      if (this._player) return this._player; // idempotent
      this._player = new StreamPlayer(opts);
      // re-expose emitter methods
      const api = this._player;
      api.on = api.emitter.on.bind(api.emitter);
      api.off = api.emitter.off.bind(api.emitter);
      api.emit = api.emitter.emit.bind(api.emitter);
      // convenience: announce region used by index/listen
      if (!document.getElementById('np-announcer')) {
        const sr = document.createElement('div');
        sr.id = 'np-announcer';
        sr.className = 'visually-hidden';
        sr.setAttribute('aria-live', 'polite');
        document.body.appendChild(sr);
      }
      return this._player;
    },

    get: function () { return this._player; }
  };

  // Attach to global namespaces used in site
  global.EmambyaStream = EmambyaStream;
  global.__EMAMBYA = global.__EMAMBYA || {};
  global.__EMAMBYA.stream = EmambyaStream;

  // Auto-init convenience: if page includes a global __EMAMBYA.config.streams, use it
  document.addEventListener('DOMContentLoaded', async function () {
    try {
      const cfg = (global.__EMAMBYA && global.__EMAMBYA.config && global.__EMAMBYA.config.stream) || null;
      if (!cfg) return;
      const player = EmambyaStream.init(Object.assign({ audioSelector: '#audio' }, cfg));
      if (cfg.streams) await player.load(cfg.streams);
    } catch (err) {
      // ignore — integration optional
      console.info('EmambyaStream: no auto-init config found or failed to init', err && err.message);
    }
  });

})(window);
