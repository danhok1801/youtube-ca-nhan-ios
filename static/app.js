(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);

  function createNativeAudioProxy() {
    const listeners = {};
    let _src = '';
    let _activeVideoId = '';
    let _currentTime = 0;
    let _duration = 0;
    let _bufferedEnd = 0;
    let _paused = true;
    let _seeking = false;
    let _rate = 1;
    let _readyState = 0;
    let _error = null;

    const post = (payload) => {
      try {
        window.webkit.messageHandlers.ytPlayer.postMessage(payload);
      } catch (_) {}
    };

    const emit = (type) => {
      const list = listeners[type];
      if (!list || !list.length) return;
      const snapshot = list.slice();
      for (const entry of snapshot) {
        if (entry.once) {
          const idx = list.indexOf(entry);
          if (idx !== -1) list.splice(idx, 1);
        }
        try { entry.fn({ type }); } catch (_) {}
      }
    };

    window.__nativeAudioEvent = (evt) => {
      if (!evt || !evt.type) return;
      if (evt.type === 'remoteNext') {
        playNext(false);
        return;
      }
      if (evt.type === 'remotePrev') {
        playPrevious();
        return;
      }
      if (evt.type === 'nativeAutoNext' || evt.type === 'nativeSync') {
        if (evt.videoId && evt.videoId !== _activeVideoId) {
          _activeVideoId = evt.videoId;
          _src = `/api/stream/${encodeURIComponent(evt.videoId)}?type=audio`;
          _currentTime = 0;
          _duration = 0;
          _bufferedEnd = 0;
          _seeking = false;
          _paused = false;
          _error = null;
        }
        handleNativeTrackAdvance(evt.videoId, evt.remainingIds);
        return;
      }
      // Drop stale events belonging to a previous video so old duration/position never leaks
      if (evt.videoId && _activeVideoId && evt.videoId !== _activeVideoId) {
        return;
      }
      if (typeof evt.currentTime === 'number' && Number.isFinite(evt.currentTime)) _currentTime = evt.currentTime;
      if (typeof evt.duration === 'number' && Number.isFinite(evt.duration) && evt.duration > 0) {
        _duration = evt.duration;
      } else if (evt.type === 'waiting' && _duration === 0) {
        _duration = 0;
      }
      if (typeof evt.bufferedEnd === 'number' && Number.isFinite(evt.bufferedEnd)) _bufferedEnd = evt.bufferedEnd;
      if (typeof evt.paused === 'boolean') _paused = evt.paused;
      if (typeof evt.readyState === 'number') _readyState = evt.readyState;

      if (evt.type === 'playing') {
        _paused = false;
        _seeking = false;
        _error = null;
        state.wantPlay = true;
      } else if (evt.type === 'pause') {
        _paused = true;
        state.wantPlay = false;
      } else if (evt.type === 'seeked') {
        _seeking = false;
      } else if (evt.type === 'error') {
        _error = { code: 4 };
      }
      emit(evt.type);
    };

    return {
      dataset: {},
      get src() { return _src; },
      set src(val) {
        _src = String(val || '');
        _currentTime = 0;
        _duration = 0;
        _bufferedEnd = 0;
        _seeking = false;
        _error = null;
        if (!_src) {
          _activeVideoId = '';
          _paused = true;
          post({ action: 'stop' });
          return;
        }
        const m = _src.match(/\/api\/stream\/([^/?]+)/);
        const videoId = m ? decodeURIComponent(m[1]) : (state.current ? state.current.id : '');
        _activeVideoId = videoId;
        const directUrl = _src.startsWith('http') ? _src : null;
        _paused = false;
        post({ action: 'load', videoId, url: directUrl, rate: _rate, boost: state.audioBoost });
      },
      get currentTime() { return _currentTime; },
      set currentTime(sec) {
        const t = Number(sec);
        if (!Number.isFinite(t)) return;
        _currentTime = Math.max(0, t);
        _seeking = true;
        post({ action: 'seek', time: _currentTime });
      },
      get duration() { return _duration; },
      get paused() { return _paused; },
      get seeking() { return _seeking; },
      get playbackRate() { return _rate; },
      set playbackRate(r) {
        const nr = Number(r) || 1;
        _rate = nr;
        post({ action: 'rate', rate: nr });
        emit('ratechange');
      },
      get volume() { return 1; },
      set volume(_) {},
      get muted() { return false; },
      set muted(_) {},
      get readyState() { return _readyState; },
      get error() { return _error; },
      get buffered() {
        return {
          length: _bufferedEnd > 0 ? 1 : 0,
          start: () => 0,
          end: () => _bufferedEnd
        };
      },
      play() {
        _paused = false;
        post({ action: 'play' });
        return Promise.resolve();
      },
      pause() {
        _paused = true;
        post({ action: 'pause' });
      },
      load() {},
      removeAttribute(name) {
        if (name === 'src') {
          _src = '';
          _paused = true;
          post({ action: 'stop' });
        }
      },
      addEventListener(type, fn, opts) {
        if (!listeners[type]) listeners[type] = [];
        listeners[type].push({ fn, once: Boolean(opts && opts.once) });
      },
      removeEventListener(type, fn) {
        if (!listeners[type]) return;
        listeners[type] = listeners[type].filter((x) => x.fn !== fn);
      }
    };
  }

  const masterAudio = window.__NATIVE_BOOST_AUDIO__ ? createNativeAudioProxy() : $('master-audio');
  const slaveVideo = $('slave-video');
  const watchSheet = $('watch-sheet');
  const playerStage = $('player-stage');
  const playerControls = $('player-controls');
  const playerSpinner = $('player-spinner');
  const progressWrap = $('progress-wrap');
  const scrubBubble = $('scrub-bubble');
  const seekSlider = $('seek-slider');
  const progressFill = $('progress-fill');
  const progressBuffer = $('progress-buffer');
  const miniProgressFill = $('mini-progress-fill');
  const timeDisplay = $('time-display');
  const mainContent = $('main-content');
  const chipsBar = $('chips-bar');

  const STORAGE_KEY = 'yt_personal_state_v1';

  const state = {
    tab: 'home',
    category: 'all',
    current: null,        // { id, title, channel, channelId, channelAvatar, thumbnail, durationSeconds, isLive, hlsUrl }
    related: [],
    qualities: [360, 720],
    quality: 720,
    playbackRate: 1,
    audioOnly: false,
    audioBoost: 4.2,      // Real-time CoreAudio DSP boost: 1.0 (Gốc), 1.9 (Vừa), 3.0 (Rất to), 4.2 (Cực đại)
    showNetSpeed: true,
    sponsorSkip: true,
    autoplay: true,
    loopMode: 'off',      // 'off' | 'all' | 'one'
    queue: [],
    pickMode: false,
    playStack: [],        // previous videos for ⏮ button
    prefetchedId: null,
    controlsTimer: null,
    isScrubbing: false,
    wantPlay: false,
    sleepUntil: 0,        // timestamp ms, or -1 for end-of-track
    sleepTimerId: null,
    searchHistory: [],
    profile: {
      history: [],
      liked: [],
      watchLater: [],
      subscriptions: [],
      playlists: [],
      updatedAt: 0
    },
    auth: {
      loggedIn: false,
      account: null,
      accounts: []
    },
    serverInfo: { lanUrl: location.origin, tunnelUrl: '' }
  };

  // -------------------------------------------------------------------------
  // Persistence (Local + Personal PC Sync)
  // -------------------------------------------------------------------------

  function loadLocalState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed.quality) state.quality = parsed.quality;
      if (typeof parsed.audioOnly === 'boolean') state.audioOnly = parsed.audioOnly;
      if (typeof parsed.audioBoost === 'number' && parsed.audioBoost >= 1) state.audioBoost = parsed.audioBoost;
      if (typeof parsed.showNetSpeed === 'boolean') state.showNetSpeed = parsed.showNetSpeed;
      if (typeof parsed.sponsorSkip === 'boolean') state.sponsorSkip = parsed.sponsorSkip;
      if (typeof parsed.autoplay === 'boolean') state.autoplay = parsed.autoplay;
      if (parsed.loopMode) state.loopMode = parsed.loopMode;
      if (Array.isArray(parsed.searchHistory)) state.searchHistory = parsed.searchHistory;
      if (parsed.profile) {
        state.profile = {
          ...state.profile,
          ...parsed.profile,
          updatedAt: Number(parsed.profile.updatedAt) || 0
        };
      }
    } catch (_) {}
  }

  const PROFILE_KEYS = ['history', 'liked', 'watchLater', 'subscriptions', 'playlists'];

  function hasAnyProfileData(prof) {
    return Boolean(prof && PROFILE_KEYS.some((k) => Array.isArray(prof[k]) && prof[k].length > 0));
  }

  function postProfileToServer() {
    return fetch('/api/profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(state.profile)
    })
      .then((r) => {
        if (!r || !r.ok) {
          showToast('Không lưu được dữ liệu (kiểm tra bộ nhớ máy)');
        }
        return r;
      })
      .catch(() => {
        showToast('Không lưu được dữ liệu (kiểm tra bộ nhớ máy)');
      });
  }

  let syncTimeout = null;
  function saveState(syncRemote = true) {
    if (syncRemote) {
      const prevTs = Number(state.profile.updatedAt) || 0;
      state.profile.updatedAt = Math.max(Date.now(), prevTs + 1);
    }

    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          quality: state.quality,
          audioOnly: state.audioOnly,
          audioBoost: state.audioBoost,
          showNetSpeed: state.showNetSpeed,
          sponsorSkip: state.sponsorSkip,
          autoplay: state.autoplay,
          loopMode: state.loopMode,
          searchHistory: state.searchHistory.slice(0, 20),
          profile: state.profile
        })
      );
    } catch (_) {}

    if (syncRemote) {
      clearTimeout(syncTimeout);
      syncTimeout = setTimeout(() => {
        postProfileToServer();
      }, 600);
    }
  }

  async function syncProfileFromServer() {
    try {
      const reqs = [fetch('/api/profile'), fetch('/api/auth/status')];
      if (!window.__NATIVE_IOS__) reqs.push(fetch('/api/info'));
      const [profRes, authRes, infoRes] = await Promise.all(reqs);
      if (profRes && profRes.ok) {
        const remote = await profRes.json();
        const remoteTs = Number(remote && remote.updatedAt) || 0;
        const localTs = Number(state.profile.updatedAt) || 0;
        const localEmpty = !hasAnyProfileData(state.profile);
        const remoteHasData = hasAnyProfileData(remote);
        if (remoteTs > localTs || (localTs === 0 && remoteTs === 0 && localEmpty && remoteHasData)) {
          for (const k of PROFILE_KEYS) {
            state.profile[k] = Array.isArray(remote[k]) ? remote[k] : [];
          }
          state.profile.updatedAt = remoteTs;
          saveState(false);
        } else if (localTs > remoteTs) {
          clearTimeout(syncTimeout);
          await postProfileToServer();
        }
      }
      if (infoRes && infoRes.ok) {
        state.serverInfo = await infoRes.json();
      }
      if (authRes && authRes.ok) {
        state.auth = await authRes.json();
        updateAccountTopBtn();
      }
    } catch (_) {}
  }

  function updateAccountTopBtn() {
    const btn = $('account-top-btn');
    if (!btn) return;
    if (state.auth && state.auth.loggedIn && state.auth.account) {
      const acc = state.auth.account;
      btn.classList.add('has-avatar');
      if (acc.avatar) {
        btn.innerHTML = `<img src="${esc(acc.avatar)}" alt="" referrerpolicy="no-referrer">`;
      } else {
        btn.textContent = (acc.name || 'G').charAt(0).toUpperCase();
      }
    } else {
      btn.classList.remove('has-avatar');
      btn.textContent = 'Đăng nhập';
    }
  }

  // -------------------------------------------------------------------------
  // Utilities
  // -------------------------------------------------------------------------

  function fmtTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '0:00';
    const s = Math.floor(sec);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    return h > 0
      ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
      : `${m}:${String(r).padStart(2, '0')}`;
  }

  function parseDurationText(str) {
    if (!str || typeof str !== 'string') return 0;
    const parts = str.trim().split(':').map((x) => Number(x));
    if (!parts.length || parts.some((x) => !Number.isFinite(x) || x < 0)) return 0;
    return parts.reduce((acc, v) => acc * 60 + v, 0);
  }

  function getEffectiveDuration() {
    const metaDur =
      state.current && Number.isFinite(state.current.durationSeconds) && state.current.durationSeconds > 0
        ? state.current.durationSeconds
        : 0;
    const audioDur =
      Number.isFinite(masterAudio.duration) && masterAudio.duration > 0
        ? masterAudio.duration
        : 0;
    if (metaDur > 0) {
      return audioDur > 0 && Math.abs(audioDur - metaDur) <= 3 ? audioDur : metaDur;
    }
    return audioDur;
  }

  const _prefetchedAt = new Map();
  function prefetchVideo(videoId) {
    if (!videoId) return;
    const now = Date.now();
    if (now - (_prefetchedAt.get(videoId) || 0) < 120000) return;
    _prefetchedAt.set(videoId, now);
    fetch(`/api/prefetch/${encodeURIComponent(videoId)}`).catch(() => {});
  }

  function esc(str) {
    const d = document.createElement('div');
    d.textContent = str == null ? '' : String(str);
    return d.innerHTML;
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2200);
  }

  function isStandaloneMode() {
    return (
      window.navigator.standalone === true ||
      window.matchMedia('(display-mode: standalone)').matches
    );
  }

  function getResumeRatio(videoId) {
    const item = state.profile.history.find((x) => x.id === videoId);
    if (!item || !item.progress || !item.durationSeconds) return 0;
    return Math.min(100, Math.max(5, Math.round((item.progress / item.durationSeconds) * 100)));
  }

  // -------------------------------------------------------------------------
  // Rendering Video Cards & Skeletons
  // -------------------------------------------------------------------------

  function renderSkeletons(container, count = 6) {
    container.innerHTML = Array.from({ length: count })
      .map(
        () => `
        <div class="video-card skeleton-card">
          <div class="thumb-wrap"></div>
          <div class="card-meta">
            <div class="skeleton-avatar"></div>
            <div class="card-info">
              <div class="skeleton-line"></div>
              <div class="skeleton-line short"></div>
            </div>
          </div>
        </div>`
      )
      .join('');
  }

  function renderVideoFeed(container, items) {
    if (!items || !items.length) {
      container.innerHTML = `<div class="empty-state">Không tìm thấy video nào.</div>`;
      return;
    }

    container.innerHTML = items
      .map((v, idx) => {
        const subParts = [v.channel, v.views, v.published].filter(Boolean).join(' · ');
        const initial = (v.channel || 'Y').trim().charAt(0).toUpperCase();
        const resumePct = v.resumePercent || getResumeRatio(v.id);
        const lazyAttr = idx < 6 ? '' : 'loading="lazy"';
        const avatarHtml = v.channelAvatar
          ? `<img src="${esc(v.channelAvatar)}" alt="" ${lazyAttr} referrerpolicy="no-referrer">`
          : esc(initial);
        const badgeCls = v.isLive ? 'duration-badge live' : 'duration-badge';

        return `
        <article class="video-card" data-vid="${esc(v.id)}">
          <div class="thumb-wrap">
            <img class="thumb-img" src="${esc(v.thumbnail)}" alt="" ${lazyAttr} referrerpolicy="no-referrer">
            ${v.duration ? `<span class="${badgeCls}">${esc(v.duration)}</span>` : ''}
            ${resumePct ? `<div class="resume-bar" style="width:${resumePct}%"></div>` : ''}
          </div>
          <div class="card-meta">
            <div class="avatar-circle" data-chid="${esc(v.channelId || '')}">${avatarHtml}</div>
            <div class="card-info">
              <h3 class="card-title">${esc(v.title)}</h3>
              <div class="card-sub">${esc(subParts)}</div>
            </div>
            <button class="card-more-btn" aria-label="Tùy chọn">⋮</button>
          </div>
        </article>`;
      })
      .join('');

    const byId = new Map(items.map((x) => [x.id, x]));
    container.querySelectorAll('.video-card').forEach((card) => {
      const vid = card.dataset.vid;
      const item = byId.get(vid);
      if (!item) return;

      card.addEventListener(
        'pointerdown',
        (e) => {
          if (state.pickMode || e.target.closest('.card-more-btn') || e.target.closest('.avatar-circle')) return;
          prefetchVideo(item.id);
        },
        { passive: true }
      );

      card.addEventListener('click', (e) => {
        const moreBtn = e.target.closest('.card-more-btn');
        if (moreBtn) {
          e.stopPropagation();
          openVideoMenu(item);
          return;
        }
        const av = e.target.closest('.avatar-circle');
        if (av && av.dataset.chid) {
          e.stopPropagation();
          openChannel(av.dataset.chid, item.channel);
          return;
        }
        if (state.pickMode) {
          const existingIdx = state.queue.findIndex((x) => x.id === item.id);
          if (existingIdx !== -1) {
            state.queue.splice(existingIdx, 1);
          } else {
            state.queue.push(item);
          }
          saveQueue();
          updateQueueUI();
          if (state.current) renderRelatedAndQueue();
          return;
        }
        playVideo(item);
      });
    });
    updateQueueUI();
  }

  // -------------------------------------------------------------------------
  // Core Lock-Screen Background Audio + Synced Video Engine
  // -------------------------------------------------------------------------

  function streamUrl(videoId, type, quality, proxy = false, raw = false) {
    const p = proxy ? '&proxy=1' : '';
    const r = raw ? '&raw=1' : '';
    return type === 'audio'
      ? `/api/stream/${encodeURIComponent(videoId)}?type=audio${p}${r}`
      : `/api/stream/${encodeURIComponent(videoId)}?type=video&q=${quality || state.quality}${p}${r}`;
  }

  function updatePlayIcons(playing) {
    $('icon-play').classList.toggle('hidden', playing);
    $('icon-pause').classList.toggle('hidden', !playing);
    $('mini-icon-play').classList.toggle('hidden', playing);
    $('mini-icon-pause').classList.toggle('hidden', !playing);
    $('bg-pill').classList.toggle('hidden', !state.current || !playing);
    $('bg-pill-label').textContent = state.audioOnly ? 'Chỉ tiếng' : 'Nền ON';
  }

  function updateAudioModeUI() {
    const active = state.audioOnly;
    $('audio-mode-poster').classList.toggle('hidden', !active);
    $('audio-only-top-btn').classList.toggle('active', active);
    $('audio-mode-btn').classList.toggle('active', active);
    $('bg-pill-label').textContent = active ? 'Chỉ tiếng' : 'Nền ON';

    if (state.current) {
      $('audio-poster-bg').src = state.current.thumbnail;
      $('audio-poster-img').src = state.current.thumbnail;
    }

    if (active) {
      if (_pendingVideoSync) {
        slaveVideo.removeEventListener('loadedmetadata', _pendingVideoSync);
        _pendingVideoSync = null;
      }
      slaveVideo.pause();
      slaveVideo.removeAttribute('src');
      slaveVideo.removeAttribute('data-src');
      slaveVideo.load();
    } else if (state.current && !document.hidden && !watchSheet.classList.contains('minimized')) {
      attachAndSyncVideo(true);
    }
  }

  let lastForegroundAt = 0;
  let lastSlavePlayAt = 0;

  function safePlaySlaveVideo() {
    if (!state.current || state.audioOnly || document.hidden || watchSheet.classList.contains('minimized')) return;
    if (slaveVideo.dataset.audioOnlyVid === state.current.id) return;
    slaveVideo.muted = true;
    try { slaveVideo.volume = 0; } catch (_) {}
    try { slaveVideo.disableRemotePlayback = true; } catch (_) {}
    lastSlavePlayAt = Date.now();
    slaveVideo.play().catch(() => {});
    // Guard: if iOS WebKit pauses masterAudio when muted video resumes, restore masterAudio immediately
    setTimeout(() => {
      if (state.current && state.wantPlay && masterAudio.paused) {
        masterAudio.play().catch(() => {});
      }
    }, 120);
  }

  let _pendingVideoSync = null;

  function attachAndSyncVideo(forceReload = false) {
    if (!state.current || state.audioOnly || state.current.isLive) return;
    if (document.hidden || watchSheet.classList.contains('minimized')) return;
    if (!forceReload && slaveVideo.dataset.audioOnlyVid === state.current.id) return;

    if (forceReload) {
      slaveVideo.dataset.rawTried = '0';
      slaveVideo.dataset.proxyTried = '0';
      slaveVideo.dataset.audioOnlyVid = '';
    }

    const targetSrc = streamUrl(state.current.id, 'video', state.quality);
    const currentPath = slaveVideo.getAttribute('data-src') || '';

    if (forceReload || currentPath !== targetSrc) {
      if (_pendingVideoSync) {
        slaveVideo.removeEventListener('loadedmetadata', _pendingVideoSync);
        _pendingVideoSync = null;
      }
      slaveVideo.setAttribute('data-src', targetSrc);
      slaveVideo.src = targetSrc;
      slaveVideo.playbackRate = state.playbackRate;
      const syncWhenReady = () => {
        _pendingVideoSync = null;
        if (Number.isFinite(masterAudio.currentTime) && masterAudio.currentTime > 0.2) {
          try { slaveVideo.currentTime = masterAudio.currentTime; } catch (_) {}
        }
        if (!masterAudio.paused) {
          safePlaySlaveVideo();
        }
      };
      _pendingVideoSync = syncWhenReady;
      slaveVideo.addEventListener('loadedmetadata', syncWhenReady, { once: true });
      try { slaveVideo.load(); } catch (_) {}
    } else {
      const drift = Math.abs(slaveVideo.currentTime - masterAudio.currentTime);
      if (drift > 0.35 && Number.isFinite(masterAudio.currentTime)) {
        try { slaveVideo.currentTime = masterAudio.currentTime; } catch (_) {}
      }
      if (!masterAudio.paused && slaveVideo.paused) {
        safePlaySlaveVideo();
      }
    }
  }

  function updateMediaSession() {
    if (!state.current) return;
    if (window.__NATIVE_BOOST_AUDIO__ && window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.ytPlayer) {
      try {
        window.webkit.messageHandlers.ytPlayer.postMessage({
          action: 'meta',
          title: state.current.title || 'YouTube Fake',
          artist: state.current.channel || 'YouTube Fake',
          artwork: `https://i.ytimg.com/vi/${state.current.id}/hqdefault.jpg`
        });
      } catch (_) {}
    }
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: state.current.title || 'YouTube',
        artist: state.current.channel || 'YouTube',
        album: 'YouTube Fake',
        artwork: [
          { src: `https://i.ytimg.com/vi/${state.current.id}/hqdefault.jpg`, sizes: '480x360', type: 'image/jpeg' },
          { src: state.current.thumbnail, sizes: '1280x720', type: 'image/jpeg' }
        ]
      });

      navigator.mediaSession.setActionHandler('play', () => {
        state.wantPlay = true;
        masterAudio.play().catch(() => {});
      });
      navigator.mediaSession.setActionHandler('pause', () => {
        state.wantPlay = false;
        masterAudio.pause();
      });
      navigator.mediaSession.setActionHandler('previoustrack', () => {
        playPrevious();
      });
      navigator.mediaSession.setActionHandler('nexttrack', () => {
        playNext(false);
      });
      navigator.mediaSession.setActionHandler('seekbackward', (d) => {
        seekRelative(-(d.seekOffset || 10));
      });
      navigator.mediaSession.setActionHandler('seekforward', (d) => {
        seekRelative(d.seekOffset || 10);
      });
      navigator.mediaSession.setActionHandler('seekto', (d) => {
        if (typeof d.seekTime === 'number') {
          seekToSeconds(d.seekTime);
        }
      });
    } catch (_) {}
  }

  function updatePositionState() {
    if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
    const dur = masterAudio.duration;
    const pos = masterAudio.currentTime;
    if (Number.isFinite(dur) && dur > 0 && Number.isFinite(pos) && pos <= dur) {
      try {
        navigator.mediaSession.setPositionState({
          duration: dur,
          playbackRate: masterAudio.playbackRate || 1,
          position: pos
        });
      } catch (_) {}
    }
  }

  function recordHistory(item, progressSec = 0) {
    const existing = state.profile.history.find((x) => x.id === item.id);
    const entry = {
      id: item.id,
      title: item.title,
      channel: item.channel,
      channelId: item.channelId || '',
      channelAvatar: item.channelAvatar || '',
      thumbnail: item.thumbnail || `https://i.ytimg.com/vi/${item.id}/hq720.jpg`,
      duration: item.duration || '',
      durationSeconds: item.durationSeconds || (existing && existing.durationSeconds) || 0,
      progress: progressSec || (existing && existing.progress) || 0,
      watchedAt: Date.now()
    };
    state.profile.history = [
      entry,
      ...state.profile.history.filter((x) => x.id !== item.id)
    ].slice(0, 150);
    saveState(true);
  }

  function playVideo(item, opts = {}) {
    if (!item || !item.id) return;

    if (state.current && state.current.id !== item.id && !opts.fromPrev) {
      state.playStack.push(state.current);
      if (state.playStack.length > 40) state.playStack.shift();
    }

    const prevSaved = state.profile.history.find((x) => x.id === item.id);
    const resumeAt =
      !opts.fromAutoNext &&
      prevSaved &&
      prevSaved.progress > 15 &&
      prevSaved.durationSeconds &&
      prevSaved.durationSeconds - prevSaved.progress > 20
        ? prevSaved.progress
        : 0;

    const parsedDur = item.durationSeconds || parseDurationText(item.duration) || 0;
    state.current = {
      id: item.id,
      title: item.title || 'Đang tải...',
      channel: item.channel || 'YouTube',
      channelId: item.channelId || '',
      channelAvatar: item.channelAvatar || '',
      thumbnail: item.thumbnail || `https://i.ytimg.com/vi/${item.id}/hq720.jpg`,
      duration: item.duration || '',
      durationSeconds: parsedDur,
      isLive: Boolean(item.isLive),
      sponsorSegments: [],
      description: ''
    };
    state.prefetchedId = null;
    state.isScrubbing = false;
    progressWrap.classList.remove('scrubbing');
    lastSkippedEnd = -1;
    renderSponsorMarkers();
    setProgressVisual(0);
    progressBuffer.style.width = '0%';
    scrubBubble.textContent = '0:00';
    timeDisplay.textContent = item.isLive
      ? '🔴 TRỰC TIẾP'
      : `0:00 / ${fmtTime(parsedDur)}`;

    // Show Watch Sheet immediately (keep minimized if auto-next happened while minimized/locked)
    watchSheet.classList.remove('hidden');
    if (!opts.fromAutoNext) {
      expandWatchSheet();
    }

    // 1. CRITICAL FOR iOS: Start masterAudio synchronously inside user gesture / ended tick!
    state.wantPlay = true;
    if (!opts.nativeAlreadyLoaded) {
      playerSpinner.classList.remove('hidden');
      masterAudio.muted = false;
      try { masterAudio.volume = 1.0; } catch (_) {}
      masterAudio.playbackRate = state.playbackRate;
      masterAudio.dataset.proxyTried = '0';
      masterAudio.src = streamUrl(item.id, 'audio');
      if (resumeAt > 0) {
        masterAudio.addEventListener(
          'loadedmetadata',
          () => {
            try { masterAudio.currentTime = resumeAt; } catch (_) {}
          },
          { once: true }
        );
      }
      masterAudio.play().catch(() => {
        updatePlayIcons(false);
        playerSpinner.classList.add('hidden');
      });
    }

    // 2. Attach synced muted H.264 video when visible and not in Audio-Only mode
    slaveVideo.dataset.proxyTried = '0';
    slaveVideo.dataset.audioOnlyVid = '';
    updateAudioModeUI();
    if (!state.audioOnly && !document.hidden && !watchSheet.classList.contains('minimized')) {
      attachAndSyncVideo(true);
    }

    // 3. Populate immediate UI & Lock Screen MediaSession
    renderWatchMeta();
    updateMediaSession();
    showControlsTemporarily();
    recordHistory(state.current, resumeAt);

    // 4. Fetch watch metadata, Up Next & SponsorBlock in parallel
    const activeId = item.id;
    fetch(`/api/watch/${encodeURIComponent(activeId)}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error('watch failed'))))
      .then((detail) => {
        if (!state.current || state.current.id !== activeId) return;
        state.current = { ...state.current, ...detail };
        if (Array.isArray(detail.qualities) && detail.qualities.length) {
          state.qualities = detail.qualities;
          const avail = detail.qualities.filter((q) => q <= state.quality);
          const actualQ = avail.length ? avail[avail.length - 1] : detail.qualities[0];
          $('quality-btn').textContent = `${actualQ}p`;
        }
        state.related = detail.related || [];

        if (detail.isLive && detail.hlsUrl && masterAudio.error) {
          masterAudio.src = detail.hlsUrl;
          masterAudio.play().catch(() => {});
        }

        renderWatchMeta();
        if (!state.isScrubbing) {
          const effDur = getEffectiveDuration();
          const effCur = masterAudio.currentTime || 0;
          if (detail.isLive) {
            timeDisplay.textContent = '🔴 TRỰC TIẾP';
          } else if (effDur > 0) {
            setProgressVisual((effCur / effDur) * 100);
            timeDisplay.textContent = `${fmtTime(effCur)} / ${fmtTime(effDur)}`;
          }
        }
        renderSponsorMarkers();
        renderRelatedAndQueue();
        updateMediaSession();
        recordHistory(state.current, masterAudio.currentTime || 0);
      })
      .catch(() => {});
  }

  function renderSponsorMarkers() {
    const box = $('sponsor-markers');
    if (!box) return;
    const c = state.current;
    const dur = getEffectiveDuration();
    const segs = (c && Array.isArray(c.sponsorSegments)) ? c.sponsorSegments : [];
    if (!state.sponsorSkip || !dur || !segs.length) {
      box.innerHTML = '';
      return;
    }
    box.innerHTML = segs
      .map((s) => {
        const left = Math.max(0, Math.min(100, (s.start / dur) * 100));
        const width = Math.max(0.4, Math.min(100 - left, ((s.end - s.start) / dur) * 100));
        return `<span class="sponsor-seg" style="left:${left}%;width:${width}%"></span>`;
      })
      .join('');
  }

  function renderWatchMeta() {
    const c = state.current;
    if (!c) return;
    $('watch-title').textContent = c.title;
    $('watch-views').textContent = c.views || '';
    $('watch-date').textContent = c.published || '';
    $('watch-channel-name').textContent = c.channel || 'YouTube';
    $('watch-subs-count').textContent = c.subscribers || '';

    const avEl = $('watch-avatar');
    if (c.channelAvatar) {
      avEl.innerHTML = `<img src="${esc(c.channelAvatar)}" alt="" referrerpolicy="no-referrer">`;
    } else {
      avEl.textContent = (c.channel || 'Y').charAt(0).toUpperCase();
    }

    $('mini-thumb').src = c.thumbnail;
    $('mini-title').textContent = c.title;
    $('mini-channel').textContent = c.channel;
    $('audio-poster-bg').src = c.thumbnail;
    $('audio-poster-img').src = c.thumbnail;

    const isLiked = state.profile.liked.some((x) => x.id === c.id);
    $('like-btn').classList.toggle('active', isLiked);
    $('like-btn').textContent = isLiked ? '👍 Đã thích' : '👍 Thích';

    const isSaved = state.profile.watchLater.some((x) => x.id === c.id);
    $('save-btn').classList.toggle('active', isSaved);
    $('save-btn').textContent = isSaved ? '✓ Đã lưu' : '➕ Nghe sau';

    const isSub = c.channelId && state.profile.subscriptions.some((s) => s.channelId === c.channelId);
    const subBtn = $('watch-sub-btn');
    subBtn.classList.toggle('subscribed', Boolean(isSub));
    subBtn.textContent = isSub ? 'Đã đăng ký' : 'Đăng ký';
  }

  function syncNativeQueue() {
    if (!window.__NATIVE_BOOST_AUDIO__) return;
    try {
      window.webkit.messageHandlers.ytPlayer.postMessage({
        action: 'syncQueue',
        queue: state.queue.slice(0, 100).map((v) => ({
          id: v.id,
          title: v.title || '',
          channel: v.channel || '',
          thumbnail: v.thumbnail || '',
          durationSeconds: Number(v.durationSeconds) || 0
        })),
        loopMode: state.loopMode || 'off',
        sleepAfterTrack: state.sleepUntil === -1
      });
    } catch (_) {}
  }

  function handleNativeTrackAdvance(videoId, remainingIds) {
    if (!videoId) return;
    let playedItem = null;
    if (Array.isArray(remainingIds)) {
      const pool = state.queue.slice();
      const nextQueue = [];
      for (const rid of remainingIds) {
        const idx = pool.findIndex((x) => x.id === rid);
        if (idx !== -1) nextQueue.push(pool.splice(idx, 1)[0]);
      }
      playedItem = pool.find((x) => x.id === videoId) || null;
      state.queue = nextQueue;
      try {
        localStorage.setItem('yt_queue_v1', JSON.stringify(state.queue.slice(0, 100)));
      } catch (_) {}
      updateQueueUI();
      if (state.current) renderRelatedAndQueue();
    }
    if (!state.current || state.current.id !== videoId) {
      playVideo(playedItem || { id: videoId }, { fromAutoNext: true, nativeAlreadyLoaded: true });
    }
  }

  function saveQueue() {
    try {
      localStorage.setItem('yt_queue_v1', JSON.stringify(state.queue.slice(0, 100)));
    } catch (_) {}
    syncNativeQueue();
  }

  function loadQueue() {
    try {
      const raw = JSON.parse(localStorage.getItem('yt_queue_v1') || '[]');
      if (Array.isArray(raw)) state.queue = raw.filter((x) => x && x.id).slice(0, 100);
    } catch (_) {}
    syncNativeQueue();
  }

  function updateQueueUI() {
    const cnt = state.queue.length;
    const topBtn = $('queue-top-btn');
    const topCnt = $('queue-top-count');
    if (topCnt) topCnt.textContent = String(cnt);
    if (topBtn) topBtn.classList.toggle('has-items', cnt > 0);

    const pickBar = $('pick-bar');
    if (pickBar) {
      pickBar.classList.toggle('hidden', !state.pickMode);
      $('pick-bar-label').textContent = cnt > 0
        ? `Đã chọn ${cnt} bài theo thứ tự`
        : 'Chạm bài hát để chọn thứ tự';
    }

    const orderMap = new Map();
    state.queue.forEach((v, idx) => orderMap.set(v.id, idx + 1));
    document.querySelectorAll('.video-card[data-vid]').forEach((card) => {
      const ord = orderMap.get(card.dataset.vid);
      const show = state.pickMode && ord;
      card.classList.toggle('pick-selected', Boolean(show));
      let badge = card.querySelector('.pick-badge');
      if (show) {
        if (!badge) {
          badge = document.createElement('span');
          badge.className = 'pick-badge';
          const tw = card.querySelector('.thumb-wrap');
          if (tw) tw.appendChild(badge);
        }
        badge.textContent = String(ord);
      } else if (badge) {
        badge.remove();
      }
    });
  }

  function moveQueueItem(idx, delta) {
    const next = idx + delta;
    if (idx < 0 || next < 0 || next >= state.queue.length) return;
    const tmp = state.queue[idx];
    state.queue[idx] = state.queue[next];
    state.queue[next] = tmp;
    saveQueue();
    updateQueueUI();
    if (state.current) renderRelatedAndQueue();
  }

  function playQueueFromStart() {
    if (!state.queue.length) {
      showToast('Chưa chọn bài hát nào');
      return;
    }
    state.pickMode = false;
    const first = state.queue.shift();
    saveQueue();
    updateQueueUI();
    closeSheet();
    playVideo(first);
    renderRelatedAndQueue();
  }

  function openQueueSheet() {
    const renderBody = () => {
      const listHtml = state.queue.length
        ? state.queue
            .map(
              (v, idx) => `
              <div class="compact-item" data-qidx="${idx}">
                <span class="q-idx">${idx + 1}</span>
                <img src="${esc(v.thumbnail)}" alt="" loading="lazy" referrerpolicy="no-referrer">
                <div class="compact-info">
                  <div class="compact-title">${esc(v.title)}</div>
                  <div class="compact-sub">${esc(v.channel || 'YouTube')}</div>
                </div>
                <div class="q-actions">
                  <button class="icon-btn q-move" data-up="${idx}" aria-label="Lên">↑</button>
                  <button class="icon-btn q-move" data-dn="${idx}" aria-label="Xuống">↓</button>
                  <button class="icon-btn q-remove" data-ridx="${idx}" aria-label="Xóa">✕</button>
                </div>
              </div>`
            )
            .join('')
        : '<div class="empty-state" style="padding:18px 8px">Chưa có bài nào. Bấm <strong>➕ Chọn nhiều bài</strong> rồi chạm vào các bài bạn thích để xếp thứ tự phát.</div>';

      return `
        <div class="queue-sheet-actions">
          ${state.queue.length ? '<button class="pick-play-btn" data-qact="play">▶ Phát theo thứ tự</button>' : ''}
          <button class="pick-done-btn" data-qact="pick">${state.pickMode ? '✓ Đang chọn bài' : '➕ Chọn nhiều bài'}</button>
          ${state.queue.length ? '<button class="pick-done-btn" data-qact="clear">Xóa hết</button>' : ''}
        </div>
        <div class="compact-list">${listHtml}</div>
      `;
    };

    const mount = () => {
      openSheet(`Hàng phát theo thứ tự (${state.queue.length})`, renderBody(), (root) => {
        root.querySelectorAll('[data-qact]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const act = btn.dataset.qact;
            if (act === 'play') {
              playQueueFromStart();
            } else if (act === 'pick') {
              state.pickMode = !state.pickMode;
              closeSheet();
              updateQueueUI();
              if (state.pickMode) showToast('Chạm vào các bài hát để xếp thứ tự phát');
            } else if (act === 'clear') {
              state.queue = [];
              saveQueue();
              updateQueueUI();
              if (state.current) renderRelatedAndQueue();
              mount();
            }
          });
        });
        root.querySelectorAll('.compact-item').forEach((row) => {
          row.addEventListener('click', (e) => {
            const up = e.target.closest('[data-up]');
            if (up) {
              e.stopPropagation();
              moveQueueItem(Number(up.dataset.up), -1);
              mount();
              return;
            }
            const dn = e.target.closest('[data-dn]');
            if (dn) {
              e.stopPropagation();
              moveQueueItem(Number(dn.dataset.dn), 1);
              mount();
              return;
            }
            const rm = e.target.closest('.q-remove');
            if (rm) {
              e.stopPropagation();
              state.queue.splice(Number(rm.dataset.ridx), 1);
              saveQueue();
              updateQueueUI();
              if (state.current) renderRelatedAndQueue();
              mount();
              return;
            }
            const idx = Number(row.dataset.qidx);
            const chosen = state.queue.splice(idx, 1)[0];
            saveQueue();
            updateQueueUI();
            closeSheet();
            if (chosen) playVideo(chosen);
          });
        });
      });
    };
    mount();
  }

  $('queue-top-btn').addEventListener('click', openQueueSheet);
  $('pick-play-btn').addEventListener('click', playQueueFromStart);
  $('pick-done-btn').addEventListener('click', () => {
    state.pickMode = false;
    updateQueueUI();
  });

  function renderRelatedAndQueue() {
    const qBox = $('queue-box');
    const qList = $('queue-list');
    if (state.queue.length > 0) {
      qBox.classList.remove('hidden');
      $('queue-count').textContent = String(state.queue.length);
      qList.innerHTML = state.queue
        .map(
          (v, idx) => `
          <div class="compact-item" data-qidx="${idx}">
            <span class="q-idx">${idx + 1}</span>
            <img src="${esc(v.thumbnail)}" alt="" loading="lazy" referrerpolicy="no-referrer">
            <div class="compact-info">
              <div class="compact-title">${esc(v.title)}</div>
              <div class="compact-sub">${esc(v.channel)}</div>
            </div>
            <div class="q-actions">
              <button class="icon-btn q-move" data-up="${idx}" aria-label="Lên">↑</button>
              <button class="icon-btn q-move" data-dn="${idx}" aria-label="Xuống">↓</button>
              <button class="icon-btn q-remove" data-ridx="${idx}" aria-label="Xóa">✕</button>
            </div>
          </div>`
        )
        .join('');
      qList.querySelectorAll('.compact-item').forEach((row) => {
        row.addEventListener('click', (e) => {
          const up = e.target.closest('[data-up]');
          if (up) {
            e.stopPropagation();
            moveQueueItem(Number(up.dataset.up), -1);
            return;
          }
          const dn = e.target.closest('[data-dn]');
          if (dn) {
            e.stopPropagation();
            moveQueueItem(Number(dn.dataset.dn), 1);
            return;
          }
          const rm = e.target.closest('.q-remove');
          if (rm) {
            e.stopPropagation();
            state.queue.splice(Number(rm.dataset.ridx), 1);
            saveQueue();
            updateQueueUI();
            renderRelatedAndQueue();
            return;
          }
          const idx = Number(row.dataset.qidx);
          const chosen = state.queue.splice(idx, 1)[0];
          saveQueue();
          updateQueueUI();
          renderRelatedAndQueue();
          if (chosen) playVideo(chosen);
        });
      });
    } else {
      qBox.classList.add('hidden');
    }

    renderVideoFeed($('related-list'), state.related);
  }

  // -------------------------------------------------------------------------
  // Audio / Video Events, Drift Correction & Lock-Screen Transitions
  // -------------------------------------------------------------------------

  masterAudio.addEventListener('loadedmetadata', () => {
    const dur = getEffectiveDuration();
    const cur = masterAudio.currentTime || 0;
    if (dur > 0 && !state.isScrubbing) {
      setProgressVisual((cur / dur) * 100);
      timeDisplay.textContent = `${fmtTime(cur)} / ${fmtTime(dur)}`;
    } else if (state.current && state.current.isLive) {
      timeDisplay.textContent = '🔴 TRỰC TIẾP';
    }
    renderSponsorMarkers();
    updatePositionState();
  });

  masterAudio.addEventListener('playing', () => {
    playerSpinner.classList.add('hidden');
    updatePlayIcons(true);
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
    if (!state.audioOnly && !document.hidden && !watchSheet.classList.contains('minimized')) {
      safePlaySlaveVideo();
    }
    updatePositionState();
  });

  masterAudio.addEventListener('pause', () => {
    const now = Date.now();
    const recentTransition = now - lastForegroundAt < 2000 || now - lastSlavePlayAt < 1000;
    if (state.current && state.wantPlay && recentTransition) {
      // iOS WebKit auto-paused audio during screen unlock / video re-attach -> keep playing!
      masterAudio.play().catch(() => {});
      return;
    }
    updatePlayIcons(false);
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
    slaveVideo.pause();
  });

  masterAudio.addEventListener('waiting', () => {
    playerSpinner.classList.remove('hidden');
    slaveVideo.pause();
  });

  masterAudio.addEventListener('seeked', () => {
    playerSpinner.classList.add('hidden');
    if (!state.audioOnly && !document.hidden && !watchSheet.classList.contains('minimized')) {
      const cur = masterAudio.currentTime || 0;
      if (slaveVideo.readyState >= 1 && Math.abs(slaveVideo.currentTime - cur) > 0.35) {
        try { slaveVideo.currentTime = cur; } catch (_) {}
      }
      if (!masterAudio.paused) {
        safePlaySlaveVideo();
      }
    }
    updatePositionState();
  });

  masterAudio.addEventListener('canplay', () => {
    if (!masterAudio.paused && !masterAudio.seeking) {
      playerSpinner.classList.add('hidden');
      if (!state.audioOnly && !document.hidden && !watchSheet.classList.contains('minimized') && slaveVideo.paused) {
        safePlaySlaveVideo();
      }
    }
  });

  masterAudio.addEventListener('error', () => {
    if (!state.current) return;
    if (!window.__NATIVE_BOOST_AUDIO__ && window.__NATIVE_IOS__ && masterAudio.dataset.proxyTried !== '1') {
      const resumePos = Number.isFinite(masterAudio.currentTime) ? masterAudio.currentTime : 0;
      masterAudio.dataset.proxyTried = '1';
      masterAudio.src = streamUrl(state.current.id, 'audio', state.quality, true);
      if (resumePos > 1) {
        masterAudio.addEventListener(
          'loadedmetadata',
          () => {
            try { masterAudio.currentTime = resumePos; } catch (_) {}
          },
          { once: true }
        );
      }
      masterAudio.play().catch(() => {});
      return;
    }
    playerSpinner.classList.add('hidden');
    updatePlayIcons(false);
    showToast('Không phát được luồng âm thanh, bấm Phát để thử lại');
  });

  slaveVideo.addEventListener('loadeddata', () => {
    if (!state.audioOnly) {
      $('audio-mode-poster').classList.add('hidden');
    }
  });

  slaveVideo.addEventListener('error', () => {
    if (!state.current || state.audioOnly || !slaveVideo.getAttribute('src')) return;
    if (window.__NATIVE_IOS__ && slaveVideo.dataset.rawTried !== '1') {
      const resumePos = Number.isFinite(masterAudio.currentTime) ? masterAudio.currentTime : 0;
      slaveVideo.dataset.rawTried = '1';
      const rawSrc = streamUrl(state.current.id, 'video', state.quality, false, true);
      slaveVideo.setAttribute('data-src', rawSrc);
      slaveVideo.src = rawSrc;
      slaveVideo.addEventListener(
        'loadedmetadata',
        () => {
          if (resumePos > 0.5) {
            try { slaveVideo.currentTime = resumePos; } catch (_) {}
          }
          if (!masterAudio.paused) safePlaySlaveVideo();
        },
        { once: true }
      );
      try { slaveVideo.load(); } catch (_) {}
      return;
    }
    if (window.__NATIVE_IOS__ && slaveVideo.dataset.proxyTried !== '1') {
      const resumePos = Number.isFinite(masterAudio.currentTime) ? masterAudio.currentTime : 0;
      slaveVideo.dataset.proxyTried = '1';
      const proxySrc = streamUrl(state.current.id, 'video', state.quality, true);
      slaveVideo.setAttribute('data-src', proxySrc);
      slaveVideo.src = proxySrc;
      if (resumePos > 1) {
        slaveVideo.addEventListener(
          'loadedmetadata',
          () => {
            try { slaveVideo.currentTime = resumePos; } catch (_) {}
          },
          { once: true }
        );
      }
      try { slaveVideo.load(); } catch (_) {}
      if (!masterAudio.paused) slaveVideo.play().catch(() => {});
      return;
    }
    slaveVideo.pause();
    if (state.current.thumbnail) {
      $('audio-poster-bg').src = state.current.thumbnail;
      $('audio-poster-img').src = state.current.thumbnail;
    }
    $('audio-mode-poster').classList.remove('hidden');
    if (slaveVideo.dataset.audioOnlyVid !== state.current.id) {
      slaveVideo.dataset.audioOnlyVid = state.current.id;
      showToast('Video này chỉ có luồng âm thanh');
    }
  });

  masterAudio.addEventListener('ratechange', () => {
    slaveVideo.playbackRate = masterAudio.playbackRate;
    updatePositionState();
  });

  let lastProgressSave = 0;
  let lastSkippedEnd = -1;
  masterAudio.addEventListener('timeupdate', () => {
    const cur = masterAudio.currentTime || 0;
    const dur = getEffectiveDuration();

    // Auto-skip baked-in sponsor/promo segments (works even while iPhone screen is locked)
    if (
      state.sponsorSkip &&
      !state.isScrubbing &&
      state.current &&
      Array.isArray(state.current.sponsorSegments)
    ) {
      for (const seg of state.current.sponsorSegments) {
        if (cur >= seg.start && cur < seg.end - 0.5 && Math.abs(lastSkippedEnd - seg.end) > 1.5) {
          lastSkippedEnd = seg.end;
          seekToSeconds(seg.end + 0.05);
          showToast('🛡️ Đã tự bỏ qua đoạn quảng cáo trong video');
          return;
        }
      }
    }

    if (dur > 0 && !state.isScrubbing) {
      const pct = Math.min(100, (cur / dur) * 100);
      setProgressVisual(pct);
      timeDisplay.textContent = `${fmtTime(cur)} / ${fmtTime(dur)}`;
    } else if (state.current && state.current.isLive) {
      timeDisplay.textContent = '🔴 TRỰC TIẾP';
    }

    if (masterAudio.buffered.length > 0 && dur > 0) {
      const bufEnd = masterAudio.buffered.end(masterAudio.buffered.length - 1);
      progressBuffer.style.width = `${Math.min(100, (bufEnd / dur) * 100)}%`;
    }

    // Soft lip-sync drift correction when video is visible (never interrupt active seeks)
    if (
      !document.hidden &&
      !state.audioOnly &&
      !masterAudio.paused &&
      !masterAudio.seeking &&
      !slaveVideo.seeking &&
      !watchSheet.classList.contains('minimized') &&
      slaveVideo.readyState >= 2
    ) {
      const drift = slaveVideo.currentTime - cur;
      if (Math.abs(drift) > 0.45) {
        try { slaveVideo.currentTime = cur; } catch (_) {}
        slaveVideo.playbackRate = state.playbackRate;
      } else if (drift > 0.09) {
        slaveVideo.playbackRate = state.playbackRate * 0.96;
      } else if (drift < -0.09) {
        slaveVideo.playbackRate = state.playbackRate * 1.04;
      } else if (slaveVideo.playbackRate !== state.playbackRate) {
        slaveVideo.playbackRate = state.playbackRate;
      }
      if (slaveVideo.paused) safePlaySlaveVideo();
    }

    // Pre-warm next track 28s before end so locked-screen transition takes <30ms
    if (dur > 0 && dur - cur < 28) {
      const candidate = peekNextTrack();
      if (candidate && candidate.id !== state.prefetchedId) {
        state.prefetchedId = candidate.id;
        fetch(`/api/prefetch/${encodeURIComponent(candidate.id)}`).catch(() => {});
      }
    }

    // Save resume position every 8s
    const now = Date.now();
    if (state.current && cur > 5 && now - lastProgressSave > 8000) {
      lastProgressSave = now;
      if (!state.current.durationSeconds && dur > 0) {
        state.current.durationSeconds = Math.floor(dur);
      }
      recordHistory(state.current, Math.floor(cur));
    }
  });

  masterAudio.addEventListener('ended', () => {
    if (state.sleepUntil === -1) {
      state.wantPlay = false;
      state.sleepUntil = 0;
      updateSleepUI();
      updatePlayIcons(false);
      return;
    }
    if (state.loopMode === 'one') {
      state.wantPlay = true;
      masterAudio.currentTime = 0;
      masterAudio.play().catch(() => {});
      return;
    }
    playNext(true);
  });

  // Screen Lock / Unlock handler: keep masterAudio running seamlessly across lock & unlock;
  // delay slaveVideo re-attach slightly after unlock so it never collides with masterAudio focus.
  function handleForegroundWake() {
    lastForegroundAt = Date.now();
    if (!state.current) return;

    if (state.wantPlay) {
      const ensureAudioRunning = () => {
        if (state.current && state.wantPlay && masterAudio.paused) {
          masterAudio.play().catch(() => {});
        }
      };
      ensureAudioRunning();
      setTimeout(ensureAudioRunning, 220);
      setTimeout(ensureAudioRunning, 650);
    }

    if (!state.audioOnly && !document.hidden && !watchSheet.classList.contains('minimized')) {
      setTimeout(() => {
        if (state.current && !state.audioOnly && !document.hidden && !watchSheet.classList.contains('minimized')) {
          attachAndSyncVideo(false);
        }
      }, 320);
    }
  }
  window.__onNativeForeground = handleForegroundWake;

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      slaveVideo.pause();
      updatePositionState();
    } else {
      handleForegroundWake();
    }
  });
  window.addEventListener('pageshow', () => {
    if (!document.hidden) handleForegroundWake();
  });

  function peekNextTrack() {
    if (state.queue.length > 0) return state.queue[0];
    if (state.autoplay && state.related.length > 0) return state.related[0];
    if (state.loopMode === 'all' && state.playStack.length > 0) return state.playStack[0];
    return null;
  }

  function playNext(fromAutoNext = false) {
    if (state.queue.length > 0) {
      const next = state.queue.shift();
      saveQueue();
      updateQueueUI();
      renderRelatedAndQueue();
      playVideo(next, { fromAutoNext });
      return;
    }
    if ((!fromAutoNext || state.autoplay) && state.related.length > 0) {
      playVideo(state.related[0], { fromAutoNext });
      return;
    }
    if (state.loopMode === 'all' && state.current) {
      masterAudio.currentTime = 0;
      masterAudio.play().catch(() => {});
    }
  }

  function playPrevious() {
    if (masterAudio.currentTime > 5) {
      seekToSeconds(0);
      return;
    }
    const prev = state.playStack.pop();
    if (prev) {
      playVideo(prev, { fromPrev: true });
    } else {
      seekToSeconds(0);
    }
  }

  function setProgressVisual(pct) {
    const clamped = Math.max(0, Math.min(100, pct));
    progressWrap.style.setProperty('--progress-pct', `${clamped}%`);
    progressFill.style.width = `${clamped}%`;
    miniProgressFill.style.width = `${clamped}%`;
    seekSlider.value = String(Math.round(clamped * 10));
  }

  function seekToSeconds(sec) {
    const dur = getEffectiveDuration();
    const clamped = dur > 0 ? Math.max(0, Math.min(dur, sec)) : Math.max(0, sec);
    const shouldPlay = !masterAudio.paused;
    if (dur > 0) {
      setProgressVisual((clamped / dur) * 100);
      timeDisplay.textContent = `${fmtTime(clamped)} / ${fmtTime(dur)}`;
    }
    try { masterAudio.currentTime = clamped; } catch (_) {}
    if (!state.audioOnly && !document.hidden && slaveVideo.readyState >= 1) {
      try { slaveVideo.currentTime = clamped; } catch (_) {}
    }
    if (shouldPlay) {
      masterAudio.play().catch(() => {});
    }
    updatePositionState();
  }

  function seekRelative(delta) {
    seekToSeconds((masterAudio.currentTime || 0) + delta);
    const rip = delta < 0 ? $('seek-ripple-left') : $('seek-ripple-right');
    rip.classList.remove('hidden');
    setTimeout(() => rip.classList.add('hidden'), 480);
  }

  // -------------------------------------------------------------------------
  // Player Controls, Gestures, Miniplayer & Sheets
  // -------------------------------------------------------------------------

  function showControlsTemporarily() {
    playerControls.classList.add('visible');
    clearTimeout(state.controlsTimer);
    if (!masterAudio.paused) {
      state.controlsTimer = setTimeout(() => {
        playerControls.classList.remove('visible');
      }, 3200);
    }
  }

  // Tap & Double-tap left/right +/-10s on player stage
  let lastStageTap = 0;
  let singleTapTimer = null;
  playerStage.addEventListener('click', (e) => {
    if (
      e.target.closest('button') ||
      e.target.closest('#progress-wrap')
    ) {
      return;
    }
    const now = Date.now();
    const rect = playerStage.getBoundingClientRect();
    const xRatio = (e.clientX - rect.left) / rect.width;

    if (now - lastStageTap < 280) {
      clearTimeout(singleTapTimer);
      lastStageTap = 0;
      if (xRatio < 0.42) seekRelative(-10);
      else if (xRatio > 0.58) seekRelative(10);
      return;
    }

    lastStageTap = now;
    singleTapTimer = setTimeout(() => {
      if (playerControls.classList.contains('visible')) {
        playerControls.classList.remove('visible');
      } else {
        showControlsTemporarily();
      }
    }, 230);
  });

  // Swipe down on player stage to minimize into Miniplayer
  let touchStartY = 0;
  playerStage.addEventListener('touchstart', (e) => {
    if (e.touches.length === 1) touchStartY = e.touches[0].clientY;
  }, { passive: true });

  playerStage.addEventListener('touchend', (e) => {
    if (!touchStartY || !e.changedTouches.length) return;
    const dy = e.changedTouches[0].clientY - touchStartY;
    touchStartY = 0;
    if (dy > 65) minimizeWatchSheet();
  }, { passive: true });

  function minimizeWatchSheet() {
    watchSheet.classList.add('minimized');
    $('mini-bar').classList.remove('hidden');
    slaveVideo.pause();
    syncNetSpeedUI();
  }

  function expandWatchSheet() {
    watchSheet.classList.remove('minimized');
    $('mini-bar').classList.add('hidden');
    if (!state.audioOnly && !document.hidden) {
      attachAndSyncVideo(false);
    }
    syncNetSpeedUI();
  }

  function closePlayer() {
    state.wantPlay = false;
    masterAudio.pause();
    masterAudio.removeAttribute('src');
    slaveVideo.pause();
    slaveVideo.removeAttribute('src');
    state.current = null;
    watchSheet.classList.add('hidden');
    updatePlayIcons(false);
    syncNetSpeedUI();
  }

  $('minimize-btn').addEventListener('click', minimizeWatchSheet);
  $('mini-tap-area').addEventListener('click', expandWatchSheet);
  $('mini-close-btn').addEventListener('click', closePlayer);
  $('bg-pill').addEventListener('click', () => {
    if (state.current) {
      watchSheet.classList.remove('hidden');
      expandWatchSheet();
    }
  });

  function togglePlayPause() {
    if (!state.current) return;
    if (masterAudio.paused) {
      state.wantPlay = true;
      masterAudio.muted = false;
      masterAudio.play().catch(() => {});
    } else {
      state.wantPlay = false;
      masterAudio.pause();
    }
    showControlsTemporarily();
  }

  $('play-pause-btn').addEventListener('click', togglePlayPause);
  $('mini-play-btn').addEventListener('click', togglePlayPause);
  $('prev-btn').addEventListener('click', playPrevious);
  $('next-btn').addEventListener('click', () => playNext(false));
  $('mini-next-btn').addEventListener('click', () => playNext(false));

  // YouTube-style Direct Touch & Pointer Scrubber (expanding red dot + floating time bubble)
  let pendingScrubTarget = 0;
  let mouseScrubbing = false;

  function scrubFromClientX(clientX) {
    const rect = progressWrap.getBoundingClientRect();
    if (!rect.width) return;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const dur = getEffectiveDuration();
    const target = ratio * dur;
    pendingScrubTarget = target;
    setProgressVisual(ratio * 100);
    scrubBubble.textContent = fmtTime(target);
    if (dur > 0) {
      timeDisplay.textContent = `${fmtTime(target)} / ${fmtTime(dur)}`;
    }
  }

  function startScrub(clientX) {
    state.isScrubbing = true;
    progressWrap.classList.add('scrubbing');
    clearTimeout(state.controlsTimer);
    playerControls.classList.add('visible');
    scrubFromClientX(clientX);
  }

  function endScrub() {
    if (!state.isScrubbing) return;
    state.isScrubbing = false;
    progressWrap.classList.remove('scrubbing');
    seekToSeconds(pendingScrubTarget);
    showControlsTemporarily();
  }

  progressWrap.addEventListener(
    'touchstart',
    (e) => {
      if (!e.touches.length) return;
      e.preventDefault();
      e.stopPropagation();
      startScrub(e.touches[0].clientX);
    },
    { passive: false }
  );

  progressWrap.addEventListener(
    'touchmove',
    (e) => {
      if (!state.isScrubbing || !e.touches.length) return;
      e.preventDefault();
      e.stopPropagation();
      scrubFromClientX(e.touches[0].clientX);
    },
    { passive: false }
  );

  progressWrap.addEventListener('touchend', (e) => {
    e.stopPropagation();
    endScrub();
  });

  progressWrap.addEventListener('touchcancel', (e) => {
    e.stopPropagation();
    endScrub();
  });

  progressWrap.addEventListener('mousedown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    mouseScrubbing = true;
    startScrub(e.clientX);
  });

  window.addEventListener('mousemove', (e) => {
    if (!mouseScrubbing) return;
    scrubFromClientX(e.clientX);
  });

  window.addEventListener('mouseup', () => {
    if (!mouseScrubbing) return;
    mouseScrubbing = false;
    endScrub();
  });

  $('fullscreen-btn').addEventListener('click', () => {
    if (state.audioOnly) {
      state.audioOnly = false;
      saveState(false);
      updateAudioModeUI();
    }
    if (slaveVideo.webkitEnterFullscreen) {
      try { slaveVideo.webkitEnterFullscreen(); } catch (_) {}
    } else if (playerStage.requestFullscreen) {
      playerStage.requestFullscreen().catch(() => {});
    }
  });

  $('pip-btn').addEventListener('click', async () => {
    if (state.audioOnly) {
      state.audioOnly = false;
      updateAudioModeUI();
    }
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else if (slaveVideo.requestPictureInPicture) {
        await slaveVideo.requestPictureInPicture();
      } else if (slaveVideo.webkitSupportsPresentationMode) {
        slaveVideo.webkitSetPresentationMode(
          slaveVideo.webkitPresentationMode === 'picture-in-picture'
            ? 'inline'
            : 'picture-in-picture'
        );
      }
    } catch (_) {
      showToast('Hãy mở video trước khi bật Hình trong hình');
    }
  });

  const BOOST_LEVELS = [
    { val: 1.0, label: '🔊 Khuếch đại: Gốc', toast: 'Âm thanh gốc 100% (tắt khuếch đại)' },
    { val: 1.9, label: '🔊 Khuếch đại: Vừa', toast: '🔥 Khuếch đại âm thanh mức Vừa (+5 dB)' },
    { val: 3.0, label: '🔥 Khuếch đại: Rất to', toast: '🔥 Khuếch đại âm thanh mức Rất to (+9 dB)' },
    { val: 4.2, label: '🔥 Khuếch đại: Cực đại', toast: '🔥 Khuếch đại âm thanh Cực đại (+12 dB chống rè)' }
  ];

  function applyAudioBoost() {
    if (window.__NATIVE_BOOST_AUDIO__ && window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.ytPlayer) {
      try {
        window.webkit.messageHandlers.ytPlayer.postMessage({ action: 'boost', boost: state.audioBoost });
      } catch (_) {}
    }
  }

  function updateBoostBtnUI() {
    const btn = $('boost-btn');
    if (!btn) return;
    if (!window.__NATIVE_BOOST_AUDIO__) {
      btn.classList.add('hidden');
      return;
    }
    const found = BOOST_LEVELS.reduce((best, cur) =>
      Math.abs(cur.val - state.audioBoost) < Math.abs(best.val - state.audioBoost) ? cur : best
    );
    btn.textContent = found.label;
    btn.classList.toggle('active', found.val > 1.05);
  }

  $('boost-btn').addEventListener('click', () => {
    const idx = BOOST_LEVELS.findIndex((x) => Math.abs(x.val - state.audioBoost) < 0.25);
    const next = BOOST_LEVELS[(idx + 1) % BOOST_LEVELS.length];
    state.audioBoost = next.val;
    saveState(false);
    updateBoostBtnUI();
    applyAudioBoost();
    showToast(next.toast);
  });

  function fmtNetSpeed(bps) {
    const n = Number(bps) || 0;
    if (n >= 1048576) return `↓ ${(n / 1048576).toFixed(1)} MB/s`;
    if (n >= 1024) return `↓ ${Math.round(n / 1024)} KB/s`;
    return `↓ ${Math.max(0, Math.round(n))} B/s`;
  }

  window.__onNetSpeed = (bps) => {
    const el = $('net-speed-val');
    if (el) el.textContent = fmtNetSpeed(bps);
  };

  function syncNetSpeedUI() {
    const hud = $('net-speed-hud');
    const btn = $('net-speed-btn');
    if (btn) {
      btn.classList.toggle('active', state.showNetSpeed);
      btn.textContent = state.showNetSpeed ? '📶 Tốc độ: Hiện' : '📶 Tốc độ: Ẩn';
    }
    const activeWatch = Boolean(state.current && !watchSheet.classList.contains('minimized') && !watchSheet.classList.contains('hidden'));
    const show = state.showNetSpeed && activeWatch;
    if (hud) hud.classList.toggle('hidden', !show);

    if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.ytPlayer) {
      try {
        window.webkit.messageHandlers.ytPlayer.postMessage({
          action: 'netSpeed',
          enabled: show && !document.hidden
        });
      } catch (_) {}
    } else if (show && navigator.connection && typeof navigator.connection.downlink === 'number') {
      const el = $('net-speed-val');
      if (el) el.textContent = `↓ ${(navigator.connection.downlink / 8).toFixed(1)} MB/s`;
    }
  }

  function toggleNetSpeed() {
    state.showNetSpeed = !state.showNetSpeed;
    saveState(false);
    syncNetSpeedUI();
    showToast(state.showNetSpeed ? '📶 Đã hiện tốc độ mạng trên khung xem' : 'Đã ẩn tốc độ mạng (bấm 📶 Tốc độ để hiện lại)');
  }

  $('net-speed-btn').addEventListener('click', toggleNetSpeed);
  $('net-speed-hud').addEventListener('click', (e) => {
    e.stopPropagation();
    toggleNetSpeed();
  });

  function updateSponsorBtnUI() {
    const btn = $('sponsor-btn');
    if (!btn) return;
    btn.classList.toggle('active', state.sponsorSkip);
    btn.textContent = state.sponsorSkip ? '🛡️ Chặn QC: Bật' : '🛡️ Chặn QC: Tắt';
    renderSponsorMarkers();
  }

  $('sponsor-btn').addEventListener('click', () => {
    state.sponsorSkip = !state.sponsorSkip;
    saveState(false);
    updateSponsorBtnUI();
    showToast(state.sponsorSkip ? 'Đã bật tự nhảy qua quảng cáo tài trợ' : 'Đã tắt nhảy quảng cáo tài trợ');
  });

  // Watch Action Pills
  function toggleAudioOnly() {
    state.audioOnly = !state.audioOnly;
    saveState(false);
    updateAudioModeUI();
    showToast(state.audioOnly ? 'Đã bật Chế độ chỉ âm thanh' : 'Đã bật hình ảnh video');
  }
  $('audio-only-top-btn').addEventListener('click', toggleAudioOnly);
  $('audio-mode-btn').addEventListener('click', toggleAudioOnly);

  $('like-btn').addEventListener('click', () => {
    if (!state.current) return;
    const idx = state.profile.liked.findIndex((x) => x.id === state.current.id);
    if (idx >= 0) {
      state.profile.liked.splice(idx, 1);
      showToast('Đã bỏ thích');
    } else {
      state.profile.liked.unshift({ ...state.current });
      showToast('Đã thêm vào Video đã thích');
    }
    saveState(true);
    renderWatchMeta();
  });

  $('save-btn').addEventListener('click', () => {
    if (!state.current) return;
    const idx = state.profile.watchLater.findIndex((x) => x.id === state.current.id);
    if (idx >= 0) {
      state.profile.watchLater.splice(idx, 1);
      showToast('Đã xóa khỏi Nghe sau');
    } else {
      state.profile.watchLater.unshift({ ...state.current });
      showToast('Đã lưu vào Nghe sau');
    }
    saveState(true);
    renderWatchMeta();
  });

  $('watch-sub-btn').addEventListener('click', () => {
    const c = state.current;
    if (!c || !c.channelId) return;
    const idx = state.profile.subscriptions.findIndex((s) => s.channelId === c.channelId);
    if (idx >= 0) {
      state.profile.subscriptions.splice(idx, 1);
      showToast(`Đã hủy đăng ký ${c.channel}`);
    } else {
      state.profile.subscriptions.unshift({
        channelId: c.channelId,
        name: c.channel,
        avatar: c.channelAvatar || ''
      });
      showToast(`Đã đăng ký ${c.channel}`);
    }
    saveState(true);
    renderWatchMeta();
  });

  $('watch-channel-tap').addEventListener('click', () => {
    if (state.current && state.current.channelId) {
      minimizeWatchSheet();
      openChannel(state.current.channelId, state.current.channel);
    }
  });

  function updateLoopUI() {
    const map = { off: '🔁 Lặp: Tắt', all: '🔁 Lặp: Tất cả', one: '🔂 Lặp: 1 bài' };
    $('loop-btn').textContent = map[state.loopMode] || map.off;
    $('loop-btn').classList.toggle('active', state.loopMode !== 'off');
    syncNativeQueue();
  }
  $('loop-btn').addEventListener('click', () => {
    const order = ['off', 'all', 'one'];
    state.loopMode = order[(order.indexOf(state.loopMode) + 1) % order.length];
    saveState(false);
    updateLoopUI();
  });

  $('autoplay-toggle').addEventListener('change', (e) => {
    state.autoplay = e.target.checked;
    saveState(false);
  });

  $('clear-queue-btn').addEventListener('click', () => {
    state.queue = [];
    saveQueue();
    updateQueueUI();
    renderRelatedAndQueue();
  });

  // -------------------------------------------------------------------------
  // Bottom Sheet Helpers (Quality, Speed, Sleep Timer, Description, Install)
  // -------------------------------------------------------------------------

  function openSheet(title, html, bindFn) {
    $('sheet-title').textContent = title;
    $('sheet-content').innerHTML = html;
    $('sheet-backdrop').classList.remove('hidden');
    $('bottom-sheet').classList.remove('hidden');
    if (bindFn) bindFn($('sheet-content'));
  }

  let authPollTimer = null;
  function closeSheet() {
    clearInterval(authPollTimer);
    authPollTimer = null;
    $('sheet-backdrop').classList.add('hidden');
    $('bottom-sheet').classList.add('hidden');
  }
  $('sheet-backdrop').addEventListener('click', closeSheet);

  $('quality-btn').addEventListener('click', () => {
    const qs = state.qualities.length ? state.qualities : [360, 480, 720, 1080];
    openSheet(
      'Chất lượng hình ảnh',
      qs
        .slice()
        .reverse()
        .map(
          (q) => `
          <button class="sheet-option" data-q="${q}">
            <span>${q}p ${q >= 720 ? 'HD' : ''}</span>
            <span>${q === state.quality ? '✓' : ''}</span>
          </button>`
        )
        .join(''),
      (root) => {
        root.querySelectorAll('.sheet-option').forEach((btn) => {
          btn.addEventListener('click', () => {
            state.quality = Number(btn.dataset.q);
            $('quality-btn').textContent = `${state.quality}p`;
            saveState(false);
            closeSheet();
            if (!state.audioOnly) attachAndSyncVideo(true);
            showToast(`Đã chọn ${state.quality}p`);
          });
        });
      }
    );
  });

  $('speed-btn').addEventListener('click', () => {
    const speeds = [0.75, 1, 1.25, 1.5, 1.75, 2];
    openSheet(
      'Tốc độ phát',
      speeds
        .map(
          (s) => `
          <button class="sheet-option" data-spd="${s}">
            <span>${s === 1 ? 'Chuẩn (1x)' : `${s}x`}</span>
            <span>${s === state.playbackRate ? '✓' : ''}</span>
          </button>`
        )
        .join(''),
      (root) => {
        root.querySelectorAll('.sheet-option').forEach((btn) => {
          btn.addEventListener('click', () => {
            state.playbackRate = Number(btn.dataset.spd);
            masterAudio.playbackRate = state.playbackRate;
            slaveVideo.playbackRate = state.playbackRate;
            $('speed-btn').textContent = `${state.playbackRate}x`;
            closeSheet();
          });
        });
      }
    );
  });

  function updateSleepUI() {
    const banner = $('sleep-banner');
    const btn = $('sleep-btn');
    clearInterval(state.sleepTimerId);
    syncNativeQueue();

    if (!state.sleepUntil) {
      banner.classList.add('hidden');
      btn.classList.remove('active');
      btn.textContent = '🌙 Hẹn giờ';
      return;
    }

    btn.classList.add('active');
    if (state.sleepUntil === -1) {
      banner.textContent = '🌙 Sẽ tự dừng phát sau khi hết bài hiện tại.';
      banner.classList.remove('hidden');
      btn.textContent = '🌙 Hết bài';
      return;
    }

    const tick = () => {
      const rem = Math.max(0, Math.ceil((state.sleepUntil - Date.now()) / 1000));
      if (rem <= 0) {
        state.wantPlay = false;
        state.sleepUntil = 0;
        masterAudio.pause();
        updateSleepUI();
        showToast('Đã tự tắt nhạc theo hẹn giờ');
        return;
      }
      banner.textContent = `🌙 Tự động tắt nhạc sau ${fmtTime(rem)} (vẫn đếm khi khóa màn hình)`;
      banner.classList.remove('hidden');
      btn.textContent = `🌙 ${Math.ceil(rem / 60)}p`;
    };
    tick();
    state.sleepTimerId = setInterval(tick, 1000);
  }

  $('sleep-btn').addEventListener('click', () => {
    const opts = [
      { label: 'Tắt hẹn giờ', min: 0 },
      { label: 'Sau 15 phút', min: 15 },
      { label: 'Sau 30 phút', min: 30 },
      { label: 'Sau 45 phút', min: 45 },
      { label: 'Sau 60 phút', min: 60 },
      { label: 'Khi kết thúc video hiện tại', min: -1 }
    ];
    openSheet(
      'Hẹn giờ tắt khi ngủ',
      opts
        .map(
          (o) => `<button class="sheet-option" data-min="${o.min}"><span>${o.label}</span></button>`
        )
        .join(''),
      (root) => {
        root.querySelectorAll('.sheet-option').forEach((b) => {
          b.addEventListener('click', () => {
            const m = Number(b.dataset.min);
            state.sleepUntil = m === 0 ? 0 : m === -1 ? -1 : Date.now() + m * 60000;
            updateSleepUI();
            closeSheet();
          });
        });
      }
    );
  });

  $('watch-title-box').addEventListener('click', () => {
    if (!state.current) return;
    const c = state.current;
    openSheet(
      'Mô tả video',
      `<div class="desc-text"><strong>${esc(c.title)}</strong>\n${esc(
        [c.views, c.published].filter(Boolean).join(' • ')
      )}\n\n${esc(c.description || 'Không có mô tả chi tiết.')}</div>`
    );
  });

  function openVideoMenu(item) {
    openSheet(
      item.title,
      `
      <button class="sheet-option" data-act="next"><span>⏭ Phát tiếp theo</span></button>
      <button class="sheet-option" data-act="queue"><span>📋 Thêm vào cuối hàng chờ</span></button>
      <button class="sheet-option" data-act="later"><span>➕ Lưu vào Nghe sau</span></button>
      ${item.channelId ? `<button class="sheet-option" data-act="channel"><span>👤 Xem kênh ${esc(item.channel)}</span></button>` : ''}
      `,
      (root) => {
        root.querySelectorAll('.sheet-option').forEach((btn) => {
          btn.addEventListener('click', () => {
            const act = btn.dataset.act;
            closeSheet();
            if (act === 'next') {
              state.queue.unshift(item);
              saveQueue();
              updateQueueUI();
              if (state.current) renderRelatedAndQueue();
              showToast('Sẽ phát ngay bài tiếp theo');
            } else if (act === 'queue') {
              state.queue.push(item);
              saveQueue();
              updateQueueUI();
              if (state.current) renderRelatedAndQueue();
              showToast('Đã thêm vào hàng chờ');
            } else if (act === 'later') {
              if (!state.profile.watchLater.some((x) => x.id === item.id)) {
                state.profile.watchLater.unshift(item);
                saveState(true);
              }
              showToast('Đã lưu vào Nghe sau');
            } else if (act === 'channel' && item.channelId) {
              openChannel(item.channelId, item.channel);
            }
          });
        });
      }
    );
  }

  function openInstallGuide() {
    const activeUrl = state.serverInfo.tunnelUrl || location.origin;
    openSheet(
      'Cài thành App riêng trên iPhone',
      `<div class="desc-text" style="line-height:1.65">1. Mở địa chỉ này bằng <strong>Safari</strong> trên iPhone:\n<strong style="color:#3ea6ff">${esc(activeUrl)}</strong>\n\n2. Nhấn nút <strong>Chia sẻ (biểu tượng ô vuông có mũi tên lên ⬆️)</strong> ở thanh dưới Safari.\n\n3. Kéo xuống chọn <strong>"Thêm vào Màn hình chính" (Add to Home Screen)</strong> rồi nhấn <strong>Thêm</strong>.\n\nApp YouTube sẽ xuất hiện trên màn hình chính iPhone toàn màn hình giống hệt app gốc. Khi đang phát video hoặc nhạc, bạn bấm nút nguồn <strong>tắt màn hình iPhone</strong> âm thanh vẫn chạy liên tục không ngắt và điều khiển được ngay trên Màn hình khóa / Tai nghe AirPods.</div>`
    );
  }
  $('install-btn').addEventListener('click', openInstallGuide);

  // -------------------------------------------------------------------------
  // Navigation, Home, Search, Subscriptions & Library
  // -------------------------------------------------------------------------

  function switchView(viewName) {
    const views = ['home', 'search', 'subs', 'you', 'channel'];
    views.forEach((v) => {
      $(`view-${v}`).classList.toggle('hidden', v !== viewName);
    });

    const showChips = viewName === 'home';
    chipsBar.classList.toggle('hidden', !showChips);
    mainContent.classList.toggle('no-chips', !showChips);

    document.querySelectorAll('.nav-tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === viewName);
    });
  }

  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab;
      state.tab = tab;
      switchView(tab);
      if (tab === 'home' && !$('home-feed').children.length) loadHome(state.category);
      if (tab === 'subs') renderSubscriptionsView();
      if (tab === 'you') renderYouView();
    });
  });

  $('brand-home').addEventListener('click', () => {
    state.tab = 'home';
    switchView('home');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });

  // Home + Category Chips
  let homeReqSeq = 0;
  let homeAbort = null;
  async function loadHome(category = 'all', forceRefresh = false) {
    const seq = ++homeReqSeq;
    if (homeAbort) homeAbort.abort();
    homeAbort = new AbortController();
    const { signal } = homeAbort;

    state.category = category;
    const feed = $('home-feed');
    feed.onclick = null;
    renderSkeletons(feed, 6);
    try {
      const url = `/api/home?category=${encodeURIComponent(category)}${forceRefresh ? '&refresh=1' : ''}`;
      const r = await fetch(url, { signal });
      if (seq !== homeReqSeq) return;
      if (r && r.ok === false) {
        throw new Error(`HTTP ${r.status}`);
      }
      const data = await r.json();
      if (seq !== homeReqSeq) return;
      if (!data.items || !data.items.length) {
        throw new Error('empty');
      }
      renderVideoFeed(feed, data.items);
    } catch (err) {
      if (seq !== homeReqSeq || (err && err.name === 'AbortError')) return;
      feed.innerHTML = `<div class="empty-state">Không tải được video. Nhấn vào đây để thử lại.</div>`;
      feed.onclick = () => {
        feed.onclick = null;
        loadHome(category, true);
      };
    }
  }

  chipsBar.querySelectorAll('.chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      chipsBar.querySelectorAll('.chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      window.scrollTo({ top: 0 });
      loadHome(chip.dataset.cat);
    });
  });

  // Search Overlay + YouTube-style Live Autocomplete
  const searchOverlay = $('search-overlay');
  const searchInput = $('search-input');
  const searchClear = $('search-clear-btn');
  const suggestBox = $('search-suggestions');
  let suggestAbort = null;

  const ICON_CLOCK_SVG = `<svg class="suggest-ico" viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M12 3a9 9 0 1 0 9 9 9.01 9.01 0 0 0-9-9Zm0 16.5A7.5 7.5 0 1 1 19.5 12 7.51 7.51 0 0 1 12 19.5Zm.75-11.75h-1.5v4.56l3.47 2.08.77-1.28-2.74-1.64V7.75Z"/></svg>`;
  const ICON_SEARCH_SVG = `<svg class="suggest-ico" viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M10.5 3a7.5 7.5 0 1 0 4.74 13.32l4.22 4.22a.75.75 0 1 0 1.06-1.06l-4.22-4.22A7.5 7.5 0 0 0 10.5 3Zm-6 7.5a6 6 0 1 1 12 0 6 6 0 0 1-12 0Z"/></svg>`;
  const ICON_FILL_SVG = `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M18.53 17.47 8.56 7.5h7.69a.75.75 0 0 0 0-1.5H6.75a.75.75 0 0 0-.75.75v9.5a.75.75 0 0 0 1.5 0V8.56l9.97 9.97a.75.75 0 1 0 1.06-1.06Z"/></svg>`;

  function formatSuggestText(text, query) {
    const q = (query || '').trim();
    if (!q) return `<span class="suggest-match">${esc(text)}</span>`;
    const lowerText = text.toLowerCase();
    const lowerQ = q.toLowerCase();
    if (lowerText.startsWith(lowerQ)) {
      const head = text.slice(0, q.length);
      const tail = text.slice(q.length);
      return `<span class="suggest-typed">${esc(head)}</span><strong class="suggest-rest">${esc(tail)}</strong>`;
    }
    const idx = lowerText.indexOf(lowerQ);
    if (idx !== -1) {
      const before = text.slice(0, idx);
      const match = text.slice(idx, idx + q.length);
      const after = text.slice(idx + q.length);
      return `<strong class="suggest-rest">${esc(before)}</strong><span class="suggest-typed">${esc(match)}</span><strong class="suggest-rest">${esc(after)}</strong>`;
    }
    return `<strong class="suggest-rest">${esc(text)}</strong>`;
  }

  function matchingHistoryItems(q) {
    const lower = (q || '').trim().toLowerCase();
    if (!lower) {
      return state.searchHistory.slice(0, 12).map((text) => ({ text, isHistory: true }));
    }
    return state.searchHistory
      .filter((h) => h.toLowerCase().includes(lower))
      .slice(0, 3)
      .map((text) => ({ text, isHistory: true }));
  }

  function openSearchOverlay(prefill = '') {
    const pickBar = $('pick-bar');
    if (pickBar) pickBar.classList.add('hidden');
    searchOverlay.classList.remove('hidden');
    searchInput.value = prefill;
    searchClear.classList.toggle('hidden', !prefill);
    renderSuggestions(matchingHistoryItems(prefill), prefill);
    setTimeout(() => searchInput.focus(), 30);
    if (prefill.trim()) fetchSuggestions(prefill.trim());
  }

  function closeSearchOverlay() {
    clearTimeout(suggestTimer);
    if (suggestAbort) {
      suggestAbort.abort();
      suggestAbort = null;
    }
    searchOverlay.classList.add('hidden');
    searchInput.blur();
    updateQueueUI();
  }

  $('open-search-btn').addEventListener('click', () => openSearchOverlay(''));
  $('search-reopen-btn').addEventListener('click', () =>
    openSearchOverlay($('search-current-text').textContent || '')
  );
  $('search-back-btn').addEventListener('click', closeSearchOverlay);
  searchClear.addEventListener('click', () => {
    searchInput.value = '';
    searchClear.classList.add('hidden');
    if (suggestAbort) {
      suggestAbort.abort();
      suggestAbort = null;
    }
    renderSuggestions(matchingHistoryItems(''), '');
    searchInput.focus();
  });

  let suggestTimer = null;
  searchInput.addEventListener('input', () => {
    const val = searchInput.value.trim();
    searchClear.classList.toggle('hidden', !val);
    clearTimeout(suggestTimer);
    if (!val) {
      if (suggestAbort) {
        suggestAbort.abort();
        suggestAbort = null;
      }
      renderSuggestions(matchingHistoryItems(''), '');
      return;
    }
    // Instant local history matches while YouTube live suggestions load
    const localHits = matchingHistoryItems(val);
    if (localHits.length) {
      renderSuggestions(localHits, val);
    }
    suggestTimer = setTimeout(() => fetchSuggestions(val), 90);
  });

  async function fetchSuggestions(q) {
    if (suggestAbort) suggestAbort.abort();
    suggestAbort = new AbortController();
    try {
      const r = await fetch(`/api/suggest?q=${encodeURIComponent(q)}`, { signal: suggestAbort.signal });
      if (!r.ok) return;
      const list = await r.json();
      if (searchInput.value.trim() !== q) return;
      const merged = [];
      const seen = new Set();
      for (const h of matchingHistoryItems(q)) {
        const key = h.text.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          merged.push(h);
        }
      }
      for (const txt of list || []) {
        const key = String(txt).toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          merged.push({ text: String(txt), isHistory: false });
        }
      }
      renderSuggestions(merged.slice(0, 12), q);
    } catch (_) {}
  }

  function renderSuggestions(items, query = '') {
    if (!items || !items.length) {
      suggestBox.innerHTML = query
        ? ''
        : `<div class="suggest-empty">Nhập từ khóa để tìm kiếm trên YouTube Fake</div>`;
      return;
    }
    suggestBox.innerHTML = items
      .map(
        (it) => `
        <div class="suggest-row" data-q="${esc(it.text)}">
          ${it.isHistory ? ICON_CLOCK_SVG : ICON_SEARCH_SVG}
          <span class="suggest-text">${formatSuggestText(it.text, query)}</span>
          ${
            it.isHistory && !query
              ? `<button type="button" class="suggest-del" data-del="${esc(it.text)}" aria-label="Xóa lịch sử">✕</button>`
              : ''
          }
          <button type="button" class="suggest-fill" data-fill="${esc(it.text)}" aria-label="Điền vào ô tìm kiếm">${ICON_FILL_SVG}</button>
        </div>`
      )
      .join('');

    suggestBox.querySelectorAll('.suggest-row').forEach((row) => {
      row.addEventListener('click', (e) => {
        const del = e.target.closest('.suggest-del');
        if (del) {
          e.stopPropagation();
          const target = del.dataset.del;
          state.searchHistory = state.searchHistory.filter((x) => x !== target);
          saveState(false);
          renderSuggestions(matchingHistoryItems(searchInput.value.trim()), searchInput.value.trim());
          return;
        }
        const fill = e.target.closest('.suggest-fill');
        if (fill) {
          e.stopPropagation();
          searchInput.value = fill.dataset.fill;
          searchClear.classList.remove('hidden');
          searchInput.focus();
          fetchSuggestions(searchInput.value.trim());
          return;
        }
        executeSearch(row.dataset.q);
      });
    });
  }

  $('search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    executeSearch(searchInput.value.trim());
  });

  let searchReqSeq = 0;
  let searchAbort = null;

  async function executeSearch(query) {
    if (!query) return;
    const seq = ++searchReqSeq;
    if (searchAbort) searchAbort.abort();
    searchAbort = new AbortController();
    const { signal } = searchAbort;

    closeSearchOverlay();
    state.searchHistory = [query, ...state.searchHistory.filter((x) => x !== query)].slice(0, 20);
    saveState(false);

    switchView('search');
    $('search-query-bar').classList.remove('hidden');
    $('search-current-text').textContent = query;
    const container = $('search-results');
    renderSkeletons(container, 6);

    try {
      let r;
      try {
        r = await fetch(`/api/search?q=${encodeURIComponent(query)}`, { signal });
      } catch (firstErr) {
        if (seq !== searchReqSeq || (firstErr && firstErr.name === 'AbortError')) throw firstErr;
        await new Promise((res) => setTimeout(res, 450));
        if (seq !== searchReqSeq) return;
        r = await fetch(`/api/search?q=${encodeURIComponent(query)}`, { signal });
      }
      if (seq !== searchReqSeq) return;
      if (r && r.ok === false) {
        throw new Error(`HTTP ${r.status}`);
      }
      let data = await r.json();
      if (seq !== searchReqSeq) return;
      if (!data.directVideoId && (!data.items || !data.items.length)) {
        await new Promise((res) => setTimeout(res, 350));
        if (seq !== searchReqSeq) return;
        const r2 = await fetch(`/api/search?q=${encodeURIComponent(query)}`, { signal });
        if (seq !== searchReqSeq) return;
        if (r2 && r2.ok) data = await r2.json();
      }
      if (seq !== searchReqSeq) return;
      if (data.directVideoId && data.items && data.items[0]) {
        playVideo(data.items[0]);
      }
      renderVideoFeed(container, data.items || []);
      if (!state.pickMode && Array.isArray(data.items)) {
        data.items.slice(0, 2).forEach((it) => {
          if (it && it.id) prefetchVideo(it.id);
        });
      }
    } catch (err) {
      if (seq !== searchReqSeq || (err && err.name === 'AbortError')) return;
      container.innerHTML = `<div class="empty-state">Tìm kiếm thất bại, vui lòng thử lại.</div>`;
    }
  }

  // Channel View
  async function openChannel(browseId, fallbackName = '') {
    switchView('channel');
    const wrap = $('channel-content');
    wrap.innerHTML = `<div class="channel-header-box"><h2>${esc(fallbackName || 'Đang tải kênh...')}</h2></div><div id="ch-feed" class="video-feed"></div>`;
    renderSkeletons($('ch-feed'), 4);

    try {
      const r = await fetch(`/api/channel/${encodeURIComponent(browseId)}`);
      const ch = await r.json();
      const isSub = state.profile.subscriptions.some((s) => s.channelId === browseId);
      wrap.innerHTML = `
        <div class="channel-header-box">
          ${ch.banner ? `<img class="channel-banner" src="${esc(ch.banner)}" alt="" referrerpolicy="no-referrer">` : ''}
          <div class="watch-channel-row" style="padding:0">
            <div class="watch-channel-left">
              <div class="avatar-circle" style="width:52px;height:52px">
                ${ch.avatar ? `<img src="${esc(ch.avatar)}" alt="" referrerpolicy="no-referrer">` : esc((ch.name || 'Y')[0])}
              </div>
              <div>
                <div class="watch-channel-name" style="font-size:17px">${esc(ch.name)}</div>
                <div class="watch-subs-count">${(ch.items || []).length} video mới</div>
              </div>
            </div>
            <button id="ch-page-sub-btn" class="sub-btn ${isSub ? 'subscribed' : ''}">
              ${isSub ? 'Đã đăng ký' : 'Đăng ký'}
            </button>
          </div>
        </div>
        <div id="ch-feed" class="video-feed"></div>`;

      $('ch-page-sub-btn').addEventListener('click', (e) => {
        const idx = state.profile.subscriptions.findIndex((s) => s.channelId === browseId);
        if (idx >= 0) {
          state.profile.subscriptions.splice(idx, 1);
          e.target.classList.remove('subscribed');
          e.target.textContent = 'Đăng ký';
        } else {
          state.profile.subscriptions.unshift({
            channelId: browseId,
            name: ch.name,
            avatar: ch.avatar || ''
          });
          e.target.classList.add('subscribed');
          e.target.textContent = 'Đã đăng ký';
        }
        saveState(true);
      });

      renderVideoFeed($('ch-feed'), ch.items || []);
    } catch (_) {
      wrap.innerHTML = `<div class="empty-state">Không tải được kênh này.</div>`;
    }
  }

  // Google / Gmail Account Login & Channel Switcher
  async function openGoogleLoginModal() {
    openSheet(
      'Đăng nhập tài khoản Google (Gmail)',
      `<div class="desc-text">Đang tạo mã liên kết Google chính thức...</div>`
    );

    try {
      const r = await fetch('/api/auth/device/start', { method: 'POST' });
      if (!r.ok) throw new Error('start failed');
      const d = await r.json();

      openSheet(
        'Đăng nhập tài khoản Google (Gmail)',
        `
        <div class="desc-text">
          Nhấn nút bên dưới để tự sao chép mã và mở trang xác thực chính thức của Google. Chọn tài khoản Gmail của bạn rồi bấm <strong>Cho phép</strong>:
        </div>
        <div class="device-code-box" id="google-user-code">${esc(d.userCode)}</div>
        <button id="copy-and-open-google" class="google-btn-primary">
          📋 Sao chép mã & Mở trang Google
        </button>
        <div class="google-mini-actions">
          <button id="copy-code-only" class="action-pill">Sao chép mã</button>
          <span id="auth-poll-label" class="lib-row-sub" style="align-self:center">
            ⏳ Đang chờ bạn bấm Cho phép trên Google...
          </span>
        </div>
        `,
        (root) => {
          const copyCode = async () => {
            try {
              await navigator.clipboard.writeText(d.userCode);
              showToast(`Đã chép mã: ${d.userCode}`);
            } catch (_) {}
          };
          root.querySelector('#copy-code-only').addEventListener('click', copyCode);
          root.querySelector('#copy-and-open-google').addEventListener('click', async () => {
            await copyCode();
            window.open(d.verificationUrl || 'https://www.google.com/device', '_blank');
          });
        }
      );

      clearInterval(authPollTimer);
      authPollTimer = setInterval(async () => {
        try {
          const pr = await fetch('/api/auth/device/poll', { method: 'POST' });
          if (!pr.ok) return;
          const res = await pr.json();
          if (res.status === 'connected') {
            clearInterval(authPollTimer);
            authPollTimer = null;
            state.auth = {
              loggedIn: true,
              account: res.account,
              accounts: res.accounts || []
            };
            updateAccountTopBtn();
            closeSheet();
            showToast(`Đã đăng nhập: ${(res.account && res.account.name) || 'Google'}`);
            loadHome('all');
            state.tab = 'you';
            switchView('you');
            renderYouView();
          } else if (res.status === 'expired' || res.status === 'error') {
            clearInterval(authPollTimer);
            const lbl = $('auth-poll-label');
            if (lbl) lbl.textContent = 'Mã đã hết hạn, vui lòng mở lại.';
          }
        } catch (_) {}
      }, Math.max(3500, (d.interval || 4) * 800));
    } catch (_) {
      openSheet(
        'Đăng nhập Google',
        `<div class="desc-text">Không lấy được mã đăng nhập, vui lòng kiểm tra mạng và thử lại.</div>`
      );
    }
  }

  function openAccountSwitcherSheet() {
    const accounts = (state.auth && state.auth.accounts) || [];
    if (!accounts.length) return;
    const curPage = (state.auth.account && state.auth.account.pageId) || '';
    openSheet(
      'Chọn kênh trong tài khoản Gmail',
      accounts
        .map(
          (a, idx) => `
          <button class="sheet-option" data-aidx="${idx}">
            <span><strong>${esc(a.name)}</strong> ${a.handle ? `<small style="color:#aaa">${esc(a.handle)}</small>` : ''}</span>
            <span>${(a.pageId || '') === curPage && a.name === (state.auth.account && state.auth.account.name) ? '✓' : ''}</span>
          </button>`
        )
        .join(''),
      (root) => {
        root.querySelectorAll('.sheet-option').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const chosen = accounts[Number(btn.dataset.aidx)];
            closeSheet();
            if (!chosen) return;
            const qs = `?pageId=${encodeURIComponent(chosen.pageId || '')}&name=${encodeURIComponent(chosen.name || '')}`;
            await fetch(`/api/auth/select-account${qs}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ pageId: chosen.pageId || '', name: chosen.name || '' })
            });
            state.auth.account = chosen;
            updateAccountTopBtn();
            showToast(`Đã chuyển sang ${chosen.name}`);
            loadHome('all');
            renderYouView();
          });
        });
      }
    );
  }

  $('account-top-btn').addEventListener('click', () => {
    if (state.auth && state.auth.loggedIn) {
      state.tab = 'you';
      switchView('you');
      renderYouView();
    } else {
      openGoogleLoginModal();
    }
  });

  // Subscriptions View
  async function renderSubscriptionsView() {
    const wrap = $('subs-content');
    const subs = state.profile.subscriptions || [];

    if (!state.auth.loggedIn && !subs.length) {
      wrap.innerHTML = `
        <div class="empty-state">
          Bạn chưa đăng ký kênh nào.<br><br>
          <button id="subs-login-btn" class="sub-btn">Đăng nhập Gmail để đồng bộ kênh đăng ký</button>
        </div>`;
      $('subs-login-btn').addEventListener('click', openGoogleLoginModal);
      return;
    }

    wrap.innerHTML = `
      ${
        subs.length
          ? `<div class="subs-strip">
              ${subs
                .map(
                  (s) => `
                <div class="sub-avatar-item" data-cid="${esc(s.channelId)}" data-cname="${esc(s.name)}">
                  <div class="avatar-circle">
                    ${s.avatar ? `<img src="${esc(s.avatar)}" alt="" referrerpolicy="no-referrer">` : esc((s.name || 'K')[0])}
                  </div>
                  <span>${esc(s.name)}</span>
                </div>`
                )
                .join('')}
            </div>`
          : ''
      }
      <div id="subs-feed" class="video-feed" style="padding-top:12px"></div>`;

    wrap.querySelectorAll('.sub-avatar-item').forEach((el) => {
      el.addEventListener('click', () => openChannel(el.dataset.cid, el.dataset.cname));
    });

    const feedEl = $('subs-feed');
    renderSkeletons(feedEl, 6);
    try {
      const merged = [];
      const seen = new Set();

      if (state.auth.loggedIn) {
        const gr = await fetch('/api/account/subscriptions').then((r) => r.json());
        for (const v of gr.items || []) {
          if (!seen.has(v.id)) {
            seen.add(v.id);
            merged.push(v);
          }
        }
      }

      if (subs.length) {
        const lists = await Promise.all(
          subs.slice(0, 3).map((s) =>
            fetch(`/api/channel/${encodeURIComponent(s.channelId)}`)
              .then((r) => r.json())
              .then((d) => d.items || [])
              .catch(() => [])
          )
        );
        for (let i = 0; i < 10; i++) {
          for (const l of lists) {
            if (l[i] && !seen.has(l[i].id)) {
              seen.add(l[i].id);
              merged.push(l[i]);
            }
          }
        }
      }

      renderVideoFeed(feedEl, merged);
    } catch (_) {
      feedEl.innerHTML = `<div class="empty-state">Không tải được danh sách kênh đăng ký.</div>`;
    }
  }

  // Personal Library & Google Watch History ("Bạn") View
  async function renderYouView() {
    const wrap = $('you-content');
    const localHist = state.profile.history || [];
    const liked = state.profile.liked || [];
    const later = state.profile.watchLater || [];
    const acc = state.auth && state.auth.loggedIn ? state.auth.account : null;
    const multiAcc = state.auth && Array.isArray(state.auth.accounts) && state.auth.accounts.length > 1;

    wrap.innerHTML = `
      <div class="google-card">
        ${
          acc
            ? `<div class="google-user-row">
                <div class="avatar-circle" style="width:48px;height:48px">
                  ${acc.avatar ? `<img src="${esc(acc.avatar)}" alt="" referrerpolicy="no-referrer">` : esc((acc.name || 'G')[0])}
                </div>
                <div style="flex:1;min-width:0">
                  <div class="watch-channel-name" style="font-size:16px">${esc(acc.name)}</div>
                  <div class="watch-subs-count">${esc(acc.handle || 'Đã đồng bộ tài khoản Google ✓')}</div>
                </div>
              </div>
              <div class="google-mini-actions">
                ${multiAcc ? `<button id="switch-ch-btn" class="action-pill">🔄 Đổi kênh phụ</button>` : ''}
                <button id="refresh-hist-btn" class="action-pill">↻ Làm mới lịch sử</button>
                <button id="logout-google-btn" class="action-pill">Đăng xuất</button>
              </div>`
            : `<div class="watch-channel-name" style="font-size:16px;margin-bottom:4px">
                Đăng nhập tài khoản Google (Gmail)
              </div>
              <div class="lib-row-sub" style="line-height:1.45">
                Kết nối tài khoản Gmail của bạn để hiển thị toàn bộ <strong>Video đã xem</strong>, đề xuất Trang chủ và kênh đã đăng ký từ YouTube thật.
              </div>
              <button id="login-google-btn" class="google-btn-primary">
                Đăng nhập bằng Google
              </button>`
        }
      </div>

      <div class="section-row" style="padding:4px 0 6px">
        <h2 class="section-heading" style="font-size:18px">
          ${acc ? `Video đã xem (${esc(acc.name)})` : 'Video đã xem gần đây'}
        </h2>
        ${!acc && localHist.length ? `<button id="clear-hist-btn" class="text-btn">Xóa lịch sử</button>` : ''}
      </div>
      <div id="hist-rail-box">
        <p class="lib-row-sub" style="margin-bottom:16px">Đang tải lịch sử xem...</p>
      </div>

      <div class="lib-menu-card">
        <button class="lib-row" id="open-all-hist-btn">
          <span>📜 Xem toàn bộ Video đã xem</span>
          <span id="hist-count-label" class="lib-row-sub">Mở danh sách ›</span>
        </button>
        <button class="lib-row" id="open-liked-btn">
          <span>👍 Video đã thích</span>
          <span class="lib-row-sub">${acc ? 'Đồng bộ Google ›' : `${liked.length} video ›`}</span>
        </button>
        <button class="lib-row" id="open-later-btn">
          <span>🕐 Xem / Nghe sau</span>
          <span class="lib-row-sub">${later.length} video ›</span>
        </button>
        <button class="lib-row" id="open-install-row">
          <span>📱 Cài đặt ra Màn hình chính iPhone</span>
          <span class="lib-row-sub">${isStandaloneMode() ? 'Đã cài ✓' : 'Hướng dẫn ›'}</span>
        </button>
      </div>

      <div id="lib-list-section"></div>
    `;

    const loginBtn = $('login-google-btn');
    if (loginBtn) loginBtn.addEventListener('click', openGoogleLoginModal);

    const switchBtn = $('switch-ch-btn');
    if (switchBtn) switchBtn.addEventListener('click', openAccountSwitcherSheet);

    const refreshBtn = $('refresh-hist-btn');
    if (refreshBtn) refreshBtn.addEventListener('click', () => renderYouView());

    const logoutBtn = $('logout-google-btn');
    if (logoutBtn) {
      logoutBtn.addEventListener('click', async () => {
        await fetch('/api/auth/logout', { method: 'POST' });
        state.auth = { loggedIn: false, account: null, accounts: [] };
        updateAccountTopBtn();
        showToast('Đã đăng xuất tài khoản Google');
        renderYouView();
        loadHome('all');
      });
    }

    const clearBtn = $('clear-hist-btn');
    if (clearBtn) {
      clearBtn.addEventListener('click', () => {
        state.profile.history = [];
        saveState(true);
        renderYouView();
      });
    }

    $('open-install-row').addEventListener('click', openInstallGuide);

    // Load merged Google + local watch history
    let fullHistory = localHist;
    try {
      const hr = await fetch('/api/account/history');
      if (hr.ok) {
        const hd = await hr.json();
        if (Array.isArray(hd.items)) fullHistory = hd.items;
      }
    } catch (_) {}

    const railBox = $('hist-rail-box');
    const countLbl = $('hist-count-label');
    if (countLbl) countLbl.textContent = `${fullHistory.length} video ›`;

    if (railBox) {
      if (fullHistory.length) {
        railBox.innerHTML = `
          <div class="history-rail">
            ${fullHistory
              .slice(0, 24)
              .map((v) => {
                const pct = v.resumePercent || getResumeRatio(v.id);
                return `
                <div class="history-card" data-vid="${esc(v.id)}">
                  <div class="thumb-wrap">
                    <img class="thumb-img" src="${esc(v.thumbnail)}" alt="" loading="lazy" referrerpolicy="no-referrer">
                    ${v.duration ? `<span class="duration-badge">${esc(v.duration)}</span>` : ''}
                    ${pct ? `<div class="resume-bar" style="width:${pct}%"></div>` : ''}
                  </div>
                  <div class="history-card-title">${esc(v.title)}</div>
                </div>`;
              })
              .join('')}
          </div>`;
        const byHist = new Map(fullHistory.map((x) => [x.id, x]));
        railBox.querySelectorAll('.history-card').forEach((card) => {
          card.addEventListener('click', () => {
            const v = byHist.get(card.dataset.vid);
            if (v) playVideo(v);
          });
        });
      } else {
        railBox.innerHTML = `<p class="lib-row-sub" style="margin-bottom:18px">Chưa có video đã xem nào.</p>`;
      }
    }

    // Automatically display full watched list underneath when signed into Google!
    const sec = $('lib-list-section');
    if (acc && fullHistory.length && sec) {
      sec.innerHTML = `<h3 class="section-heading" style="margin:8px 0 12px">Tất cả video đã xem của tài khoản</h3><div id="sub-lib-feed" class="video-feed"></div>`;
      renderVideoFeed($('sub-lib-feed'), fullHistory);
    }

    $('open-all-hist-btn').addEventListener('click', () => {
      sec.innerHTML = `<h3 class="section-heading" style="margin:8px 0 12px">Tất cả video đã xem</h3><div id="sub-lib-feed" class="video-feed"></div>`;
      renderVideoFeed($('sub-lib-feed'), fullHistory);
      sec.scrollIntoView({ behavior: 'smooth' });
    });

    $('open-liked-btn').addEventListener('click', async () => {
      sec.innerHTML = `<h3 class="section-heading" style="margin:8px 0 12px">Video đã thích</h3><div id="sub-lib-feed" class="video-feed"></div>`;
      renderSkeletons($('sub-lib-feed'), 4);
      try {
        const lr = await fetch('/api/account/liked').then((r) => r.json());
        renderVideoFeed($('sub-lib-feed'), lr.items || liked);
      } catch (_) {
        renderVideoFeed($('sub-lib-feed'), liked);
      }
    });

    $('open-later-btn').addEventListener('click', () => {
      sec.innerHTML = `<h3 class="section-heading" style="margin:8px 0 12px">Xem / Nghe sau</h3><div id="sub-lib-feed" class="video-feed"></div>`;
      renderVideoFeed($('sub-lib-feed'), later);
    });
  }

  // -------------------------------------------------------------------------
  // Boot
  // -------------------------------------------------------------------------

  async function ensurePinUnlocked() {
    try {
      const r = await fetch('/api/pin/check');
      if (!r.ok) return true;
      const d = await r.json();
      if (!d.required || d.unlocked) return true;

      return await new Promise((resolve) => {
        openSheet(
          '🔒 Mở khóa YouTube Fake',
          `
          <div class="desc-text" style="margin-bottom:12px">
            Nhập mã PIN riêng của bạn (chỉ cần nhập 1 lần duy nhất trên iPhone này):
          </div>
          <form id="pin-form" style="display:flex;gap:8px">
            <input id="pin-input" type="password" inputmode="numeric" placeholder="Mã PIN..." style="flex:1;background:#141414;border:1px solid #383838;padding:11px 14px;border-radius:10px;font-size:16px">
            <button type="submit" class="sub-btn">Mở</button>
          </form>
          <div id="pin-err" class="lib-row-sub" style="color:#ff5c7c;margin-top:8px"></div>
          `,
          (root) => {
            root.querySelector('#pin-form').addEventListener('submit', async (e) => {
              e.preventDefault();
              const pin = root.querySelector('#pin-input').value.trim();
              const res = await fetch('/api/pin/unlock', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ pin })
              });
              if (res.ok) {
                closeSheet();
                resolve(true);
              } else {
                root.querySelector('#pin-err').textContent = 'Mã PIN không đúng, vui lòng thử lại.';
              }
            });
          }
        );
      });
    } catch (_) {
      return true;
    }
  }

  function init() {
    loadLocalState();
    $('quality-btn').textContent = `${state.quality}p`;
    $('autoplay-toggle').checked = state.autoplay;
    updateLoopUI();
    updateBoostBtnUI();
    applyAudioBoost();
    syncNetSpeedUI();
    updateSponsorBtnUI();
    updateAudioModeUI();
    loadQueue();
    updateQueueUI();

    if (!isStandaloneMode() && !window.__NATIVE_IOS__) {
      $('install-btn').classList.remove('hidden');
    }

    if ('serviceWorker' in navigator && location.protocol === 'https:') {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }

    if (window.__NATIVE_IOS__) {
      syncProfileFromServer();
      loadHome('all');
    } else {
      ensurePinUnlocked().then(() => {
        syncProfileFromServer();
        loadHome('all');
      });
    }
  }

  init();
})();
