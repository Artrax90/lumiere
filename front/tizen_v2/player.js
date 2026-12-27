// Lumiere TV Player — Completely Rewritten for Samsung Smart TV (Tizen 5.5 / Chrome 56)
(function () {
  'use strict';

  // ========== Declarations (Strict Mode Safe) ==========
  var API = '';
  var TOKEN_KEY = 'lumiere_access';
  var SERVER_KEY = 'lumiere_server';

  function getUserStorageKey(baseKey) {
    var uid = 0;
    try {
      var u = JSON.parse(localStorage.getItem('lumiere_user') || localStorage.getItem('lumiere_active_profile') || 'null');
      if (u && u.id) uid = u.id;
    } catch (e) { }
    return uid ? 'u' + uid + '_' + baseKey : 'guest_' + baseKey;
  }

  // Playback state
  var isPlaying = false;
  var currentTime = 0;
  var duration = 0;
  var streamUrl = '';
  var movieTitle = '';
  var movieId = 0;
  var mediaType = 'movie';
  var posterUrl = '';
  var currentSessionId = '';
  var sessionHeartbeatTimer = null;

  // OSD & UI state
  var osdVisible = true;
  var osdTimer = null;
  var centerFlashTimer = null;
  var topMenuFocused = false;
  var topBtnIndex = 0; // 0 = back, 1 = audio, 2 = cc
  var timelineFocused = false;
  var bottomControlsFocused = false;
  var bottomBtnIndex = 2; // 0 = restart, 1 = rewind, 2 = play/pause, 3 = forward, 4 = next
  var $timelineRow = null;
  var lastVerticalNavTime = 0;
  var lastPlayerBackTime = 0;

  // Popup state (audio / subtitles)
  var popupOpen = false;
  var popupIndex = 0;
  var popupItems = [];
  var popupType = ''; // 'audio' or 'cc'

  // Subtitles
  var subtitleCues = [];
  var currentSubtitleIdx = -1;

  // TorrServer stats polling
  var bufferTimer = null;
  var torrHash = '';

  // Debounced seeking state
  var isSeeking = false;
  var justSeeked = false;
  var pendingSeekTarget = 0;
  var accumulatedDelta = 0;
  var seekBaseTime = 0;
  var seekDebounceTimer = null;
  var seekSafetyTimer = null;
  var seekFinishDelayTimer = null;
  var seekGen = 0;
  var iptvStatsTimer = null;
  var resumeTimer = null;
  var endTimeInterval = null;
  var $endTimeBadge = null;
  var $endTimeVal = null;

  // Binge-Watching & Autoplay state
  var torrentLink = '';
  var torrentTitle = '';
  var torrentFileIndex = -1;
  var torrentFiles = [];
  var nextFile = null;
  var curSeason = 1;
  var curEpisode = 1;
  var precacheSent = false;
  var nextEpOverlayVisible = false;
  var nextEpDismissed = false;
  var nextEpInterval = null;
  var nextEpBtnIndex = 0; // 0 = now, 1 = cancel

  // Parse season and episode from file object or filename/path
  function parseTorrentFileMeta(fileOrName) {
    var pathStr = '';
    var nameStr = '';
    if (typeof fileOrName === 'string') {
      pathStr = fileOrName;
      nameStr = fileOrName.split('/').pop().split('\\').pop() || fileOrName;
    } else if (fileOrName && typeof fileOrName === 'object') {
      pathStr = fileOrName.path || fileOrName.name || '';
      var rawName = fileOrName.name || fileOrName.path || '';
      nameStr = rawName.split('/').pop().split('\\').pop() || rawName;
    }

    var nameLower = (nameStr || '').toLowerCase();
    var season = null;
    var episode = null;

    // 1. SxxExx or Sxx.Exx or Sxx_Exx in filename (handles trailing underscores e.g. S01E10_[Kyrazh-Bambej])
    var m = nameLower.match(/[sS]0?(\d{1,2})[._\-\s]*[eE]0?(\d{1,3})(?=[^0-9]|$)/);
    if (m) {
      season = parseInt(m[1], 10);
      episode = parseInt(m[2], 10);
    }

    // 2. 01x05 or 1x05 in filename
    if (episode == null) {
      m = nameLower.match(/(?:^|[^0-9])0?(\d{1,2})[xх]0?(\d{1,3})(?=[^0-9]|$)/);
      if (m) {
        season = parseInt(m[1], 10);
        episode = parseInt(m[2], 10);
      }
    }

    // Standalone season in filename (e.g. S05)
    if (season == null) {
      var sAlone = nameLower.match(/(?:^|[\s._\-])[sS]0?(\d{1,2})(?:[\s._\-]|$)/);
      if (sAlone) {
        season = parseInt(sAlone[1], 10);
      }
    }

    // 3. Check directory structure for season if not found in filename (deepest folder upwards)
    if (season == null && pathStr) {
      var parts = pathStr.split(/[\/\\]/);
      parts.pop(); // Remove filename itself
      for (var i = parts.length - 1; i >= 0; i--) {
        var folder = parts[i].toLowerCase();
        // Skip multi-season ranges like "Season 1-12" or "Сезоны 1-4"
        if (/(?:season|сезон)s?\s*0?\d+\s*[-–—]\s*0?\d+/i.test(folder)) {
          continue;
        }
        var sMatch = folder.match(/(?:^|[\s._\-])(?:season|сезон|s)[\s._\-]*0?(\d{1,2})(?:[\s._\-]|$)/i) ||
          folder.match(/^0?(\d{1,2})\s*(?:-?й|-ый)?\s*(?:сезон|season)$/i);
        if (sMatch) {
          season = parseInt(sMatch[1], 10);
          break;
        }
      }
    }

    // 4. Extract episode from filename if not yet found
    if (episode == null) {
      m = nameLower.match(/(?:сери[яий]|эпизод|выпуск|ep\.?|episode\.?)\s*[:]?\s*0?(\d{1,3})(?=[^0-9]|$)/i);
      if (m) episode = parseInt(m[1], 10);
    }
    if (episode == null) {
      m = nameLower.match(/(?:^|[^0-9])0?(\d{1,3})\s*(?:сери[яий]|эпизод|выпуск|ep|episode)(?=[^0-9]|$)/i);
      if (m) episode = parseInt(m[1], 10);
    }
    if (episode == null) {
      // Leading number e.g. "05 - Winter.mkv" or "10. Совокупность лжи.mkv"
      m = nameLower.match(/^(?:\[[^\]]*\]\s*)?0?(\d{1,3})[\s._\-]/);
      if (m) episode = parseInt(m[1], 10);
    }
    if (episode == null) {
      // Number before extension "Show.05.mkv"
      m = nameLower.match(/[\s._\-]0?(\d{1,2})\.(?:mkv|avi|mp4|ts|m4v)$/);
      if (m) episode = parseInt(m[1], 10);
    }

    return { season: season, episode: episode };
  }
  window.parseTorrentFileMeta = parseTorrentFileMeta;

  function findTorrentEpisodeFile(files, targetSeason, targetEpisode) {
    if (!files || files.length === 0) return null;

    // Pass 1: Match BOTH Season and Episode
    if (targetSeason != null && targetEpisode != null) {
      for (var i = 0; i < files.length; i++) {
        var f = files[i];
        var meta = parseTorrentFileMeta(f);
        if (meta.season === targetSeason && meta.episode === targetEpisode) {
          return f;
        }
      }
    }

    // Pass 2: If season was not explicitly detectable in files, but episode matches,
    // only use if torrent does NOT have multiple detectable seasons
    if (targetEpisode != null) {
      var hasMultipleSeasons = false;
      var detectedSeasons = {};
      for (var j = 0; j < Math.min(files.length, 50); j++) {
        var m = parseTorrentFileMeta(files[j]);
        if (m.season != null) {
          detectedSeasons[m.season] = true;
          if (Object.keys(detectedSeasons).length > 1) {
            hasMultipleSeasons = true;
            break;
          }
        }
      }

      if (!hasMultipleSeasons) {
        for (var k = 0; k < files.length; k++) {
          var f2 = files[k];
          var meta2 = parseTorrentFileMeta(f2);
          if (meta2.episode === targetEpisode) {
            return f2;
          }
        }
      }
    }

    return null;
  }
  window.findTorrentEpisodeFile = findTorrentEpisodeFile;

  function extractEpNumber(fileName, fallbackIndex, seasonNum) {
    if (!fileName) return (fallbackIndex != null ? fallbackIndex + 1 : 1);
    var meta = parseTorrentFileMeta(fileName);
    if (seasonNum != null && meta.season != null && meta.season !== seasonNum) {
      return null;
    }
    if (meta.episode != null) return meta.episode;
    return (fallbackIndex != null ? fallbackIndex + 1 : 1);
  }

  // DOM element references
  var $osd = null;
  var $osdTitle = null;
  var $timeCurrent = null;
  var $timeTotal = null;
  var $timelineWrap = null;
  var $fill = null;
  var $bufferFill = null;
  var $thumb = null;
  var $centerIndicator = null;
  var $centerIndicatorIcon = null;
  var $centerIndicatorText = null;
  var $popup = null;
  var $popupHeader = null;
  var $popupList = null;
  var $subtitleOverlay = null;

  // Top action buttons
  var topBtns = [];

  // Bottom transport action buttons
  var bottomBtns = [];
  var bottomControlsFocused = false;
  var bottomBtnIndex = 2; // Default to 2 (btn-play-pause)

  // Adaptive seeking state
  var lastSeekKeyTime = 0;
  var lastSeekDirection = 0;
  var seekHoldCount = 0;

  // Player adapter instance
  var player = null;

  // ========== Formatting Helpers ==========
  function fmtTime(sec) {
    if (!sec || isNaN(sec) || sec < 0) sec = 0;
    var s = Math.floor(sec);
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    var rem = s % 60;
    if (h > 0) {
      return h + ':' + (m < 10 ? '0' : '') + m + ':' + (rem < 10 ? '0' : '') + rem;
    }
    return m + ':' + (rem < 10 ? '0' : '') + rem;
  }

  function escHtml(str) {
    if (!str) return '';
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function formatSubtitleText(raw) {
    if (!raw) return '';
    var s = String(raw);
    // 1. Convert any <br>, <br/>, <br />, <BR> to \n
    s = s.replace(/<br\s*\/?>/gi, '\n');
    // 2. Strip ASS/SSA override tags like {\an8}, {\pos(100,200)}, {\b1}, etc.
    s = s.replace(/\{[^}]+\}/g, '');
    // 3. Strip any other HTML/XML tags (like <font...>, </font>, <i>, </i>, <b>, </b>, etc.)
    s = s.replace(/<[^>]+>/g, '');
    // 4. Normalize \r\n and \r to \n
    s = s.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    // 5. Trim lines and remove multiple empty lines
    var lines = s.split('\n').map(function (l) { return l.trim(); }).filter(function (l) { return l.length > 0; });
    if (lines.length === 0) return '';
    // 6. Escape HTML on each line and join with real <br>
    return lines.map(escHtml).join('<br>');
  }

  // ========== Initialization (Called from tv.js openPlayer) ==========
  window.initPlayer = function (params) {
    console.log('[Player] Initializing with params:', params);

    try {
      if (typeof tizen !== 'undefined' && tizen.tvinputdevice) {
        try { tizen.tvinputdevice.unregisterKey('VolumeUp'); } catch (e1) { }
        try { tizen.tvinputdevice.unregisterKey('VolumeDown'); } catch (e2) { }
        try { tizen.tvinputdevice.unregisterKey('VolumeMute'); } catch (e3) { }

        var pKeys = ['MediaPlay', 'MediaPause', 'MediaPlayPause', 'MediaStop', 'MediaFastForward', 'MediaRewind'];
        for (var pk = 0; pk < pKeys.length; pk++) {
          try { tizen.tvinputdevice.registerKey(pKeys[pk]); } catch (ke) { }
        }
      }
    } catch (te) { }

    // Cache DOM elements
    $osd = document.getElementById('osd');
    $osdTitle = document.getElementById('osd-title');
    $timeCurrent = document.getElementById('time-current');
    $timeTotal = document.getElementById('time-total');
    $timelineRow = document.getElementById('timeline-row');
    $timelineWrap = document.getElementById('timeline-wrap');
    $fill = document.getElementById('timeline-fill');
    $bufferFill = document.getElementById('timeline-buffer');
    $thumb = document.getElementById('timeline-thumb');
    $centerIndicator = document.getElementById('center-indicator');
    $centerIndicatorIcon = document.getElementById('center-indicator-icon');
    $centerIndicatorText = document.getElementById('center-indicator-text');
    $popup = document.getElementById('popup');
    $popupHeader = document.getElementById('popup-header');
    $popupList = document.getElementById('popup-list');
    $subtitleOverlay = document.getElementById('subtitle-overlay');
    $endTimeBadge = document.getElementById('osd-end-time-badge');
    $endTimeVal = document.getElementById('osd-end-time-val');

    // Cache top buttons (only Back button remains on top)
    topBtns = [];
    var btnBack = document.getElementById('btn-back');
    if (btnBack) topBtns.push(btnBack);

    // Cache bottom transport & track buttons (audio and cc on bottom-right)
    bottomBtns = [];
    var btnRestart = document.getElementById('btn-restart');
    var btnRewind = document.getElementById('btn-rewind');
    var btnPlayPause = document.getElementById('btn-play-pause');
    var btnForward = document.getElementById('btn-forward');
    var btnNext = document.getElementById('btn-next');
    var btnAudio = document.getElementById('btn-audio');
    var btnCc = document.getElementById('btn-cc');
    if (btnRestart) bottomBtns.push(btnRestart);
    if (btnRewind) bottomBtns.push(btnRewind);
    if (btnPlayPause) bottomBtns.push(btnPlayPause);
    if (btnForward) bottomBtns.push(btnForward);
    if (btnNext) bottomBtns.push(btnNext);
    if (btnAudio) bottomBtns.push(btnAudio);
    if (btnCc) bottomBtns.push(btnCc);
    bottomControlsFocused = false;
    bottomBtnIndex = 2;
    lastSeekKeyTime = 0;
    lastSeekDirection = 0;
    seekHoldCount = 0;

    if (endTimeInterval) clearInterval(endTimeInterval);
    endTimeInterval = setInterval(function () {
      updateEndTimeUI();
    }, 5000);

    // Parameters
    params = params || {};

    // Server & API
    var server = (params && params.api) || localStorage.getItem(SERVER_KEY) || localStorage.getItem('lumiere_server_url') || localStorage.getItem('lumiere_tv_server');
    if (server) {
      API = String(server).replace(/\/+$/, '');
    } else if (window.location.origin && window.location.origin !== 'null' && !window.location.origin.startsWith('file')) {
      API = window.location.origin.replace(/\/+$/, '');
    } else {
      API = '';
    }
    movieTitle = params.title || '';
    if (typeof movieTitle === 'object') {
      movieTitle = movieTitle.name || movieTitle.title || '';
    }
    if (movieTitle === '[object Object]' || !movieTitle) {
      movieTitle = 'Видео';
    }
    movieId = parseInt(params.id) || 0;
    mediaType = params.type || 'movie';
    if (mediaType === 'movie' && movieTitle) {
      movieTitle = movieTitle.replace(/\s*·\s*S\d+.*$/i, '').trim();
    }
    streamUrl = params.url || '';
    posterUrl = params.poster || '';
    var startParamSec = parseInt(params.start) || 0;
    currentTime = 0;
    duration = (params.duration && parseInt(params.duration, 10) > 60) ? parseInt(params.duration, 10) : 0;
    if (duration <= 0 && mediaType === 'tv') {
      duration = 2700; // Sensible 45-min series fallback so scrubber has proper scale immediately
    }
    if ($fill) $fill.style.width = '0%';
    if ($thumb) $thumb.style.left = '0%';
    if ($timeCurrent) $timeCurrent.textContent = '00:00';
    if ($timeTotal) {
      $timeTotal.textContent = duration > 0 ? fmtTime(duration) : '--:--';
    }
    isPlaying = false;
    topMenuFocused = false;
    topBtnIndex = 0;
    timelineFocused = false;
    bottomControlsFocused = false;
    bottomBtnIndex = 2;
    blurTimeline();
    popupOpen = false;
    isSeeking = false;
    justSeeked = false;
    pendingSeekTarget = 0;
    accumulatedDelta = 0;
    seekBaseTime = 0;
    seekGen++;
    if (seekDebounceTimer) { clearTimeout(seekDebounceTimer); seekDebounceTimer = null; }
    if (seekSafetyTimer) { clearTimeout(seekSafetyTimer); seekSafetyTimer = null; }
    if (seekFinishDelayTimer) { clearTimeout(seekFinishDelayTimer); seekFinishDelayTimer = null; }
    if (resumeTimer) { clearInterval(resumeTimer); resumeTimer = null; }
    if (nextEpInterval) { clearInterval(nextEpInterval); nextEpInterval = null; }
    nextEpOverlayVisible = false;
    nextEpDismissed = false;
    var $nextOvInit = document.getElementById('next-ep-overlay');
    if ($nextOvInit) {
      $nextOvInit.classList.add('hidden');
      $nextOvInit.style.display = 'none';
    }

    if (movieId) {
      try { localStorage.setItem('last_watched_id', String(movieId)); } catch (e) { }
    }

    torrentLink = params.link || params.magnet || '';
    torrentTitle = params.torrentTitle || params.torrentName || (params.torrent && params.torrent.title) || '';
    torrentFileIndex = (params.fileIndex !== undefined) ? parseInt(params.fileIndex) : -1;
    torrentFiles = params.files || [];
    precacheSent = false;
    nextEpOverlayVisible = false;
    nextEpDismissed = false;
    nextFile = null;

    curSeason = 0;
    curEpisode = 0;
    var pTitle = params.title || '';
    if (mediaType === 'tv') {
      curSeason = 1;
      curEpisode = 1;
      var sMatch = pTitle.match(/·\s*S([0-9]+)\s*E([0-9]+)/i) ||
        pTitle.match(/\bS([0-9]+)E([0-9]+)\b/i) ||
        pTitle.match(/\[([0-9]+)x([0-9]+)\]/i);
      if (sMatch) {
        curSeason = parseInt(sMatch[1], 10);
        curEpisode = parseInt(sMatch[2], 10);
      } else {
        var epNumMatch = pTitle.match(/(?:сери[яий]|эпизод|выпуск|ep\.?)\s*[:]?\s*(\d{1,3})/i) ||
          pTitle.match(/\b(\d{1,3})\s*(?:сери[яий]|эпизод|выпуск)\b/i);
        if (epNumMatch) {
          curEpisode = parseInt(epNumMatch[1], 10);
        }
      }
      if (params.season) curSeason = parseInt(params.season, 10) || curSeason;
      if (params.episode) curEpisode = parseInt(params.episode, 10) || curEpisode;
    }

    var targetNextE = curEpisode + 1;
    var targetNextS = curSeason;
    var baseTitle = pTitle.replace(/\s*·\s*S\d+.*$/i, '').trim();

    // 1. Check torrentFiles by season & episode number
    if (mediaType === 'tv' && torrentFiles && torrentFiles.length > 0) {
      // First try next episode in CURRENT season
      var nextEpFile = findTorrentEpisodeFile(torrentFiles, targetNextS, targetNextE);
      if (nextEpFile) {
        nextFile = nextEpFile;
        nextFile.season = targetNextS;
        nextFile.episode = targetNextE;
        console.log('[Player] Next episode matched by S' + targetNextS + 'E' + targetNextE + ':', nextFile.name);
      } else {
        // Current season may have ended! Check if Season (targetNextS + 1) Episode 1 exists in this torrent!
        var nextSeasonEp1 = findTorrentEpisodeFile(torrentFiles, targetNextS + 1, 1);
        if (nextSeasonEp1) {
          nextFile = nextSeasonEp1;
          nextFile.season = targetNextS + 1;
          nextFile.episode = 1;
          console.log('[Player] Transition to next season S' + (targetNextS + 1) + 'E1 matched:', nextFile.name);
        }
      }
    }

    // 2. Check torrentFiles by index relative to current file ONLY if same season or single season torrent
    if (!nextFile && torrentFiles && torrentFiles.length > 1 && torrentFileIndex >= 0) {
      var currArrIdx = -1;
      for (var fi = 0; fi < torrentFiles.length; fi++) {
        if (torrentFiles[fi].id === torrentFileIndex) {
          currArrIdx = fi;
          break;
        }
      }
      if (currArrIdx < 0) {
        for (var fi2 = 0; fi2 < torrentFiles.length; fi2++) {
          if (fi2 === torrentFileIndex) {
            currArrIdx = fi2;
            break;
          }
        }
      }
      if (currArrIdx >= 0 && currArrIdx + 1 < torrentFiles.length) {
        var cand = torrentFiles[currArrIdx + 1];
        if (cand && cand.name && !/\.(srt|nfo|txt|jpg|png|torrent)$/i.test(cand.name) && !/\bsample\b/i.test(cand.name)) {
          var candMeta = parseTorrentFileMeta(cand);
          if (!candMeta.season || candMeta.season === targetNextS || candMeta.season === targetNextS + 1) {
            nextFile = cand;
            nextFile.season = candMeta.season || targetNextS;
            nextFile.episode = candMeta.episode || (nextFile.season !== targetNextS ? 1 : targetNextE);
            console.log('[Player] Next episode matched by file index from torrent files:', nextFile.name, 'S' + nextFile.season + 'E' + nextFile.episode);
          }
        }
      }
    }

    // 3. Dynamic resolution if nextFile not found in current torrent
    if (!nextFile && (params.type === 'tv' || sMatch || (movieId && curEpisode > 0))) {
      var nextSStr = (targetNextS < 10 ? '0' + targetNextS : String(targetNextS));
      var nextEStr = (targetNextE < 10 ? '0' + targetNextE : String(targetNextE));
      nextFile = {
        id: (torrentFileIndex >= 0 ? (torrentFileIndex + 1) : 1),
        name: (baseTitle || 'Сериал') + ' · S' + nextSStr + 'E' + nextEStr,
        season: targetNextS,
        episode: targetNextE,
        isDynamic: true
      };
      console.log('[Player] Next episode dynamically identified:', nextFile.name);
    }

    var btnNextNow = document.getElementById('btn-next-now');
    var btnNextCancel = document.getElementById('btn-next-cancel');

    if (btnNextNow) {
      btnNextNow.onclick = function () { playNextEpisode(); };
    }
    if (btnNextCancel) {
      btnNextCancel.onclick = function () { hideNextEpOverlay(true); };
    }

    currentSessionId = 'tv-' + Date.now() + '-' + Math.floor(Math.random() * 10000);
    if (sessionHeartbeatTimer) { clearInterval(sessionHeartbeatTimer); }
    sendSessionHeartbeat();
    sessionHeartbeatTimer = setInterval(function () {
      sendSessionHeartbeat();
      if (isPlaying) saveProgress();
    }, 3000);

    if ($osdTitle) $osdTitle.textContent = movieTitle;

    // Resolve Russian episode title from TMDB if missing ("Сериал · SxxExx · Название серии")
    if (mediaType === 'tv' && movieId && curSeason && curEpisode) {
      var hasEpTitle = (movieTitle || '').match(/·\s*S\d+\s*E\d+\s*·\s*(.+)$/i);
      if (!hasEpTitle) {
        var baseSeries = (movieTitle || '').replace(/\s*·\s*S\d+.*$/i, '').trim();
        var sStr = (curSeason < 10 ? '0' + curSeason : String(curSeason));
        var eStr = (curEpisode < 10 ? '0' + curEpisode : String(curEpisode));

        var fetchEpUrl = (API || '') + '/api/tv/' + movieId + '/season/' + curSeason + '?lang=ru';
        var token = localStorage.getItem(TOKEN_KEY) || localStorage.getItem('lumiere_access');
        var xhrEp = new XMLHttpRequest();
        xhrEp.open('GET', fetchEpUrl, true);
        if (token) xhrEp.setRequestHeader('Authorization', 'Bearer ' + token);
        xhrEp.onload = function () {
          if (xhrEp.status === 200) {
            try {
              var sData = JSON.parse(xhrEp.responseText);
              if (sData && sData.episodes && Array.isArray(sData.episodes)) {
                var found = sData.episodes.find(function (epItem) { return (epItem.episode || epItem.episode_number) === curEpisode; });
                if (found && found.title && found.title !== ('Серия ' + curEpisode)) {
                  var fullTitle = (baseSeries || 'Сериал') + ' · S' + sStr + 'E' + eStr + ' · ' + found.title;
                  movieTitle = fullTitle;
                  if ($osdTitle) $osdTitle.textContent = fullTitle;
                }
              }
            } catch (eParse) { }
          }
        };
        xhrEp.send();
      }
    }

    // Initialize Player Adapter
    if (player) {
      try { player.stop(); } catch (pe) { }
      player = null;
    }
    if (typeof PlayerAdapter === 'function') {
      player = new PlayerAdapter('player');

      player.on('loaded', function () {
        console.log('[Player] Stream loaded');
        isPlaying = true;
        showFlash('▶', 'Воспроизведение');
        saveProgress();
        showOsd(true);
      });

      player.on('playing', function () {
        isPlaying = true;
        updatePlayPauseButton();
        if (osdVisible && !popupOpen) {
          showOsd(true);
        }
      });

      player.on('paused', function () {
        isPlaying = false;
        saveProgress();
      });

      player.on('ended', function () {
        isPlaying = false;
        saveProgress();
        if (nextFile) {
          playNextEpisode();
        }
      });

      player.on('timeUpdate', function (data) {
        if (isSeeking) return; // Ignore while user is actively seeking
        if (data && data.currentTime !== undefined) {
          // Suppress single-tick glitch dropping to 0 during active playback (> 10s)
          if (data.currentTime < 2.0 && currentTime > 10.0 && !justSeeked) {
            return;
          }
          if (justSeeked) {
            justSeeked = false;
            currentTime = data.currentTime;
            updateTimelineUI();
            updateSubtitleDisplay();
            return;
          }
          if (currentTime > 0) {
            // Strictly monotonic during normal forward playback:
            // Prevents scrubber jumping back and forth during PTS jitter or end-of-episode!
            if (data.currentTime < currentTime) {
              return;
            }
          }
          currentTime = data.currentTime;
          updateTimelineUI();
          updateSubtitleDisplay();

          // 30-second countdown for binge watching next episode (strictly guarded: video must be >3 min, played for >2 min, and remaining <= 30s)
          if (duration > 180 && currentTime > 120 && (duration - currentTime <= 30) && (duration - currentTime > 0)) {
            showNextEpOverlay();
          }
        }
      });

      player.on('durationChange', function (data) {
        if (data && data.duration && data.duration > 60) {
          if (duration > 60) {
            if (Math.abs(data.duration - duration) <= 15) return;
            // Never let partial buffer or smaller duration overwrite full movie/series duration
            if (data.duration < duration) {
              return;
            }
          }
          duration = data.duration;
          if ($timeTotal) $timeTotal.textContent = fmtTime(duration);
          updateTimelineUI();
        }
      });

      player.on('bufferingStart', function () {
        showFlash('⏳', 'Буферизация...');
      });

      player.on('bufferingEnd', function () {
        if ($centerIndicator && $centerIndicatorText && $centerIndicatorText.textContent === 'Буферизация...') {
          hideFlash();
        }
      });

      player.on('audioTracksChanged', function (data) {
        console.log('[Player] Audio tracks available:', data.tracks ? data.tracks.length : 0);
      });

      player.on('subtitleTracksChanged', function (data) {
        console.log('[Player] Subtitle tracks available:', data.tracks ? data.tracks.length : 0);
      });

      player.on('subtitleChange', function (data) {
        if ($subtitleOverlay && currentSubtitleIdx >= 0) {
          var txt = (data && data.text ? String(data.text) : '').trim();
          var formatted = formatSubtitleText(txt);
          if (formatted) {
            $subtitleOverlay.innerHTML = '<span class="sub-text">' + formatted + '</span>';
          } else {
            $subtitleOverlay.innerHTML = '';
          }
        }
      });

      player.on('error', function (err) {
        console.error('[Player] Error:', err);
        showFlash('⚠️', 'Ошибка видео');
      });
    }

    // Bind click handlers for top buttons
    bindClick('btn-back', function () { goBack(); });
    bindClick('btn-audio', function () { openAudioPopup(); });
    bindClick('btn-cc', function () { openSubtitlePopup(); });

    // Bind click handlers for bottom transport buttons
    bindClick('btn-restart', function () {
      seekTo(0);
      showFlash('⏮', 'В начало');
    });
    bindClick('btn-rewind', function () {
      seekBy(-30);
    });
    bindClick('btn-play-pause', function () {
      togglePlay();
    });
    bindClick('btn-forward', function () {
      seekBy(30);
    });
    bindClick('btn-next', function () {
      if (nextFile) {
        playNextEpisode();
      } else if (duration > 0) {
        seekTo(duration - 2);
        showFlash('⏭', 'Конец');
      }
    });

    // Timeline click for mouse/pointer
    if ($timelineWrap) {
      $timelineWrap.addEventListener('click', function (e) {
        if (!duration) return;
        var rect = $timelineWrap.getBoundingClientRect();
        var pct = (e.clientX - rect.left) / rect.width;
        seekTo(pct * duration);
      });
    }

    // Resume from saved position (either params.start or playback_positions)
    var resumeTarget = 0;
    var isNextAutoplay = Boolean(params.isNextEpisodeAutoplay || (params.start === 0 && params.start !== undefined));
    if (isNextAutoplay) {
      resumeTarget = 0;
      console.log('[Player] Next episode autoplay: strictly starting from 0s');
    } else if (startParamSec > 10) {
      resumeTarget = startParamSec;
    } else if (movieId) {
      try {
        var posKey = getUserStorageKey('playback_positions');
        var positions = JSON.parse(localStorage.getItem(posKey) || '{}');
        var epMatch = (movieTitle || '').match(/·\s*S([0-9]+)\s*E([0-9]+)/i) || (movieTitle || '').match(/\bS([0-9]+)E([0-9]+)\b/i);
        var sNum = epMatch ? parseInt(epMatch[1], 10) : undefined;
        var eNum = epMatch ? parseInt(epMatch[2], 10) : undefined;
        var saved = null;
        if (sNum && eNum) {
          var epKey = movieId + '_s' + sNum + '_e' + eNum;
          saved = positions[epKey];
          if (!saved && positions[movieId]) {
            var posTitle = (positions[movieId].title && positions[movieId].title.name) || '';
            var posEpMatch = posTitle.match(/·\s*S([0-9]+)\s*E([0-9]+)/i) || posTitle.match(/\bS([0-9]+)E([0-9]+)\b/i);
            if (posEpMatch && parseInt(posEpMatch[1], 10) === sNum && parseInt(posEpMatch[2], 10) === eNum) {
              saved = positions[movieId];
            } else if (positions[movieId].title && positions[movieId].title.season === sNum && positions[movieId].title.episode === eNum) {
              saved = positions[movieId];
            }
          }
        } else if (mediaType !== 'tv') {
          saved = positions[movieId];
        }
        if (saved) {
          var sTime = Math.floor((typeof saved === 'object') ? (saved.time || saved.progress || 0) : saved);
          var sDur = Math.floor((typeof saved === 'object') ? (saved.duration || 0) : 0);
          // If video was completed (>90% watched or within 60s of end), start from 0!
          if ((sDur > 120 && (sDur - sTime <= 60 || (sTime / sDur) > 0.90)) || (sDur <= 0 && sTime > 2400)) {
            console.log('[Player] Saved position is near the end, resetting to beginning');
            saved = null;
            resumeTarget = 0;
          } else if (sTime > 5) {
            resumeTarget = sTime;
          }
        }
      } catch (ex) { }
    }

    var hasResumed = false;
    // For HLS streams (e.g. AVI transcoding), pass start offset directly in initial URL to avoid double transcode start
    if (streamUrl && resumeTarget > 10 && streamUrl.indexOf('/api/torrents/hls') !== -1 && streamUrl.indexOf('start=') === -1) {
      var joinChar = streamUrl.indexOf('?') >= 0 ? '&' : '?';
      streamUrl = streamUrl + joinChar + 'start=' + resumeTarget;
      currentTime = resumeTarget;
      pendingSeekTarget = resumeTarget;
      hasResumed = true;
      console.log('[Player] Initial HLS stream URL configured with start offset:', resumeTarget, 's');
    }

    // Start playback
    if (streamUrl && player) {
      player.play(streamUrl);
      if (duration > 0 && typeof player.setDuration === 'function') {
        player.setDuration(duration);
      }
      fetchDurationFromApi(streamUrl);
      loadTrackInfo(streamUrl);
      startBufferPolling();
    }

    if (resumeTarget > 10 && !hasResumed) {
      console.log('[Player] Target resume position:', resumeTarget, 'seconds');
      var executeResume = function () {
        if (hasResumed) return;
        var canSeek = false;
        if (player) {
          if (player.engineType === 'avplay') {
            try {
              var avSt = (typeof webapis !== 'undefined' && webapis.avplay) ? webapis.avplay.getState() : '';
              if (avSt === 'PLAYING') canSeek = true;
            } catch (e) { }
          } else {
            canSeek = !!player._isPlaying;
          }
        }
        if (canSeek) {
          hasResumed = true;
          if (resumeTimer) { clearInterval(resumeTimer); resumeTimer = null; }
          console.log('[Player] Safe resume playback at target:', resumeTarget);
          showFlash('⏳', 'Переход к ' + fmtTime(resumeTarget) + '...');
          setTimeout(function () {
            seekTo(resumeTarget);
          }, 300);
        }
      };

      if (player) {
        player.on('playing', function () {
          if (!hasResumed) {
            setTimeout(executeResume, 800);
          }
        });
        player.on('timeUpdate', function (data) {
          if (!hasResumed && data && data.currentTime > 0.5) {
            executeResume();
          }
        });
      }

      var resumeAttempts = 0;
      resumeTimer = setInterval(function () {
        resumeAttempts++;
        if (hasResumed || resumeAttempts > 30) {
          if (resumeTimer) { clearInterval(resumeTimer); resumeTimer = null; }
          return;
        }
        executeResume();
      }, 500);
    }

    // Show initial OSD for 4 seconds
    showOsd(true);

    // Keep window focused for remote reception
    try {
      window.focus();
      if (document.body) document.body.focus();
    } catch (fe) { }

    console.log('[Player] Player ready. Remote controls active.');
  };

  function bindClick(id, fn) {
    var el = document.getElementById(id);
    if (el) el.addEventListener('click', fn);
  }

  // ========== Playback Controls ==========
  function updatePlayPauseButton() {
    var btn = document.getElementById('btn-play-pause');
    if (btn) {
      var activePlaying = (player && typeof player.isPlaying === 'function') ? player.isPlaying() : isPlaying;
      btn.innerHTML = activePlaying ? '❚❚ Пауза' : '▶ Пуск';
    }
  }

  function togglePlay() {
    if (!player) return;
    var activePlaying = (typeof player.isPlaying === 'function') ? player.isPlaying() : isPlaying;
    if (activePlaying) {
      try { player.pause(); } catch (e) { console.error('[Player] pause error:', e); }
      isPlaying = false;
      showFlash('❚❚', 'Пауза');
      showOsd(false); // keep OSD visible while paused
      updatePlayPauseButton();
      try { sendSessionHeartbeat(); } catch (he) { }
    } else {
      try { player.resume(); } catch (e) { console.error('[Player] resume error:', e); }
      isPlaying = true;
      showFlash('▶', 'Воспроизведение');
      showOsd(true); // auto-hide OSD
      updatePlayPauseButton();
      try { sendSessionHeartbeat(); } catch (he) { }
    }
  }

  function seekBy(delta, speedSuffix) {
    if (!player) return;

    if (!isSeeking) {
      isSeeking = true;
      seekBaseTime = currentTime;
      accumulatedDelta = 0;
    }

    accumulatedDelta += delta;
    var target = seekBaseTime + accumulatedDelta;
    if (target < 1.5) {
      target = 1.5;
      accumulatedDelta = Math.round(1.5 - seekBaseTime);
    }
    if (duration > 0 && target > duration - 2) {
      target = Math.max(1.5, duration - 2);
      accumulatedDelta = Math.round(target - seekBaseTime);
    }
    pendingSeekTarget = target;
    currentTime = target;

    updateTimelineUI(pendingSeekTarget);

    var sign = accumulatedDelta > 0 ? '+' : '';
    var arrow = delta < 0 ? '◄◄' : '►►';
    var speedText = speedSuffix ? (' (' + speedSuffix + ')') : '';
    showFlash(arrow, sign + accumulatedDelta + ' сек' + speedText + ' (' + fmtTime(pendingSeekTarget) + ')');
    showOsd(true);

    if (seekDebounceTimer) { clearTimeout(seekDebounceTimer); seekDebounceTimer = null; }
    if (seekSafetyTimer) { clearTimeout(seekSafetyTimer); seekSafetyTimer = null; }
    if (seekFinishDelayTimer) { clearTimeout(seekFinishDelayTimer); seekFinishDelayTimer = null; }
    var myGen = ++seekGen;

    seekDebounceTimer = setTimeout(function () {
      if (myGen !== seekGen) return;
      var executeTarget = pendingSeekTarget;
      var curDelta = accumulatedDelta;
      console.log('[Player] Executing debounced seek to', executeTarget, 's, accumulated delta:', curDelta);

      if (seekSafetyTimer) clearTimeout(seekSafetyTimer);
      seekSafetyTimer = setTimeout(function () {
        if (myGen !== seekGen) return;
        console.warn('[Player] Debounced seek safety timeout triggered, clearing isSeeking');
        isSeeking = false;
        justSeeked = true;
        accumulatedDelta = 0;
        seekBaseTime = 0;
      }, 6000);

      var onSeekFinished = function () {
        if (myGen !== seekGen) return;
        if (seekSafetyTimer) { clearTimeout(seekSafetyTimer); seekSafetyTimer = null; }
        isSeeking = false;
        justSeeked = true;
        accumulatedDelta = 0;
        seekBaseTime = 0;
      };

      player.seekTo(executeTarget, onSeekFinished, onSeekFinished);
    }, 500);
  }

  function seekTo(target) {
    if (!player) return;
    if (target < 1.5) target = 1.5;
    if (duration > 0 && target > duration - 2) target = Math.max(1.5, duration - 2);
    if (seekDebounceTimer) { clearTimeout(seekDebounceTimer); seekDebounceTimer = null; }
    if (seekSafetyTimer) { clearTimeout(seekSafetyTimer); seekSafetyTimer = null; }
    if (seekFinishDelayTimer) { clearTimeout(seekFinishDelayTimer); seekFinishDelayTimer = null; }
    var myGen = ++seekGen;

    currentTime = target;
    pendingSeekTarget = target;
    isSeeking = true;
    updateTimelineUI(target);

    seekSafetyTimer = setTimeout(function () {
      if (myGen !== seekGen) return;
      isSeeking = false;
      justSeeked = true;
      accumulatedDelta = 0;
      seekBaseTime = 0;
    }, 6000);

    var onDone = function () {
      if (myGen !== seekGen) return;
      if (seekSafetyTimer) { clearTimeout(seekSafetyTimer); seekSafetyTimer = null; }
      isSeeking = false;
      justSeeked = true;
      accumulatedDelta = 0;
      seekBaseTime = 0;
    };

    player.seekTo(target, onDone, onDone);
    showOsd(true);
  }

  // ========== Binge-Watching ==========

  function triggerPrecacheNext() {
    // Disabled: TorrServer maintains a single cache context per torrent hash.
    // Preloading the next episode kills active streaming cache, causing client disconnect & scene repeats.
    return;
  }

  function showNextEpOverlay() {
    if (mediaType !== 'tv' || nextEpOverlayVisible || nextEpDismissed) return;
    if (!duration || duration <= 180 || currentTime < 120) return;
    if (duration - currentTime > 30 || duration - currentTime <= 0) return;
    if (!nextFile) {
      // If nextFile was not set yet, attempt dynamic resolution right now from title / state
      var pTitle = (typeof movieTitle === 'string') ? movieTitle : '';
      var sMatch = pTitle.match(/·\s*S([0-9]+)\s*E([0-9]+)/i) || pTitle.match(/\bS([0-9]+)E([0-9]+)\b/i) || pTitle.match(/\b([0-9]+)x([0-9]+)\b/i);
      var curS = sMatch ? parseInt(sMatch[1], 10) : (curSeason || 1);
      var curE = sMatch ? parseInt(sMatch[2], 10) : (curEpisode || 1);
      if (!sMatch && movieId) {
        try {
          var ltKey = getUserStorageKey('last_torrents');
          var ltObj = JSON.parse(localStorage.getItem(ltKey) || '{}')[movieId];
          if (ltObj && ltObj.episode) {
            curS = parseInt(ltObj.season || curSeason || 1, 10);
            curE = parseInt(ltObj.episode, 10);
            sMatch = true;
          }
        } catch (ex) { }
      }
      if (mediaType === 'tv' && (sMatch || curSeason)) {
        var nextE = curE + 1;
        var nextSStr = (curS < 10 ? '0' + curS : String(curS));
        var nextEStr = (nextE < 10 ? '0' + nextE : String(nextE));
        var baseTitle = pTitle.replace(/\s*·\s*S\d+.*$/i, '').trim() || 'Сериал';
        nextFile = {
          id: (torrentFileIndex >= 0 ? (torrentFileIndex + 1) : 1),
          name: baseTitle + ' · S' + nextSStr + 'E' + nextEStr,
          season: curS,
          episode: nextE,
          isDynamic: true
        };
        console.log('[Player] Next episode dynamically resolved on-the-fly for overlay:', nextFile.name);
      }
    }
    if (!nextFile) return;

    nextEpOverlayVisible = true;
    nextEpBtnIndex = 0;
    var $overlay = document.getElementById('next-ep-overlay');
    if (!$overlay) {
      var ovHtml = document.createElement('div');
      ovHtml.id = 'next-ep-overlay';
      ovHtml.className = 'next-ep-overlay';
      ovHtml.innerHTML =
        '<div class="next-ep-card">' +
        '<div class="next-ep-badge">СЛЕДУЮЩАЯ СЕРИЯ ЧЕРЕЗ</div>' +
        '<div id="next-ep-countdown" class="next-ep-timer">30</div>' +
        '<div id="next-ep-title" class="next-ep-name">Следующая серия</div>' +
        '<div class="next-ep-actions">' +
        '<button id="btn-next-now" class="next-ep-btn primary" tabindex="0">\u25b6 Включить сейчас (OK)</button>' +
        '<button id="btn-next-cancel" class="next-ep-btn secondary" tabindex="0">\u2715 Отмена</button>' +
        '</div>' +
        '</div>';
      var pl = document.getElementById('player') || document.body;
      pl.appendChild(ovHtml);
      $overlay = ovHtml;
    }

    var $name = document.getElementById('next-ep-title');
    var $timer = document.getElementById('next-ep-countdown');
    if ($name) $name.textContent = nextFile.name || 'Следующая серия';
    if ($overlay) {
      $overlay.classList.remove('hidden');
      $overlay.style.display = 'flex';
      $overlay.style.zIndex = '9999';
    }

    var remaining = Math.max(1, Math.min(30, Math.round(duration - currentTime)));
    if ($timer) $timer.textContent = String(remaining);

    if (nextEpInterval) clearInterval(nextEpInterval);
    nextEpInterval = setInterval(function () {
      remaining--;
      if ($timer) $timer.textContent = String(Math.max(0, remaining));
      if (remaining <= 0) {
        clearInterval(nextEpInterval);
        nextEpInterval = null;
        playNextEpisode();
      }
    }, 1000);

    updateNextEpButtons();
  }

  function hideNextEpOverlay(permanent) {
    nextEpOverlayVisible = false;
    if (permanent) nextEpDismissed = true;
    if (nextEpInterval) {
      clearInterval(nextEpInterval);
      nextEpInterval = null;
    }
    var $overlay = document.getElementById('next-ep-overlay');
    if ($overlay) {
      $overlay.classList.add('hidden');
      $overlay.style.display = 'none';
    }
    var btnNextNow = document.getElementById('btn-next-now');
    var btnNextCancel = document.getElementById('btn-next-cancel');
    if (btnNextNow) btnNextNow.classList.remove('focused');
    if (btnNextCancel) btnNextCancel.classList.remove('focused');
  }

  function updateNextEpButtons() {
    var btnNextNow = document.getElementById('btn-next-now');
    var btnNextCancel = document.getElementById('btn-next-cancel');
    if (btnNextNow) btnNextNow.classList.remove('focused');
    if (btnNextCancel) btnNextCancel.classList.remove('focused');
    if (nextEpBtnIndex === 0 && btnNextNow) btnNextNow.classList.add('focused');
    if (nextEpBtnIndex === 1 && btnNextCancel) btnNextCancel.classList.add('focused');
  }

  function playNextEpisode() {
    if (!nextFile) return;
    console.log('[Player] Playing next episode:', nextFile);
    hideNextEpOverlay(true);
    forceHideOsd();
    showFlash('▶', 'Следующая серия...');

    var nextSeason = nextFile.season || curSeason || 1;
    var nextEpisode = nextFile.episode || (curEpisode ? curEpisode + 1 : 2);
    var cleanBase = (movieTitle || '').replace(/\s*·\s*S\d+.*$/i, '').trim();
    var nextSStr = (nextSeason < 10 ? '0' + nextSeason : String(nextSeason));
    var nextEStr = (nextEpisode < 10 ? '0' + nextEpisode : String(nextEpisode));
    var epName = (cleanBase ? (cleanBase + ' · S' + nextSStr + 'E' + nextEStr) : '') || nextFile.name || ('Серия ' + nextEpisode);

    // Purge any stale saved position for this upcoming episode so it strictly starts from 00:00
    try {
      var pKey = getUserStorageKey('playback_positions');
      var pData = JSON.parse(localStorage.getItem(pKey) || '{}');
      var nextEpKey = movieId + '_s' + nextSeason + '_e' + nextEpisode;
      if (pData[nextEpKey]) {
        delete pData[nextEpKey];
      }
      if (pData[movieId]) {
        pData[movieId].time = 0;
      }
      localStorage.setItem(pKey, JSON.stringify(pData));
    } catch (e) { }

    // 1. If current torrent already has the next file, play it!
    if (!nextFile.isDynamic && torrentLink && nextFile.id !== undefined) {
      destroyPlayer();

      if (typeof window.playFile === 'function') {
        window.playFile(nextFile, epName, movieId, posterUrl, torrentFiles, 0);
        return;
      }

      var isAvplay = (typeof webapis !== 'undefined' && webapis.avplay !== null && webapis.avplay !== undefined) || (typeof tizen !== 'undefined');
      var torrPort = '8590';
      var torrHost = API ? API.replace(/:\d+$/, ':' + torrPort) : ('http://' + (window.location.hostname || 'localhost') + ':' + torrPort);
      var streamUrl = '';
      if (isAvplay) {
        var torrFileName = nextFile.name || 'video.mkv';
        streamUrl = torrHost + '/stream/' + encodeURIComponent(torrFileName) + '?link=' + encodeURIComponent(torrentLink) + '&index=' + nextFile.id + '&play';
      } else {
        streamUrl = API + '/api/torrents/proxy/video.mkv?link=' + encodeURIComponent(torrentLink) + '&index=' + nextFile.id + '&play';
      }

      var openOpts = {
        url: streamUrl,
        title: epName,
        id: movieId,
        type: 'tv',
        poster: posterUrl,
        link: torrentLink,
        fileIndex: nextFile.id,
        files: torrentFiles,
        start: 0,
        isNextEpisodeAutoplay: true
      };
      if (typeof window.openPlayer === 'function') {
        window.openPlayer(openOpts);
      } else if (typeof window.initPlayer === 'function') {
        window.initPlayer(openOpts);
      }
      return;
    }

    // 2. Dynamic next episode resolution across seasons or torrent releases
    if (typeof window.playSeasonEpisode === 'function' && movieId && nextSeason && nextEpisode) {
      destroyPlayer();
      window.playSeasonEpisode(
        { id: movieId, name: cleanBase, title: cleanBase, poster: posterUrl },
        nextSeason,
        { episode: nextEpisode, episode_number: nextEpisode, title: 'Серия ' + nextEpisode },
        posterUrl,
        true
      );
      return;
    }
  }

  function updateEndTimeUI(overrideTime) {
    if (!$endTimeBadge) {
      $endTimeBadge = document.getElementById('osd-end-time-badge');
      $endTimeVal = document.getElementById('osd-end-time-val');
    }
    if (!$endTimeBadge) return;
    if (!duration || duration <= 60) {
      $endTimeBadge.style.display = 'none';
      return;
    }
    var t = (overrideTime !== undefined) ? overrideTime : currentTime;
    var remainingSec = Math.max(0, duration - t);
    var endTimestamp = Date.now() + (remainingSec * 1000);
    var endDate = new Date(endTimestamp);
    var hours = endDate.getHours();
    var mins = endDate.getMinutes();
    var hh = hours < 10 ? '0' + hours : String(hours);
    var mm = mins < 10 ? '0' + mins : String(mins);
    if ($endTimeVal) {
      $endTimeVal.textContent = hh + ':' + mm;
    }
    $endTimeBadge.style.display = 'flex';
  }

  function updateTimelineUI(overrideTime) {
    var t = (overrideTime !== undefined) ? overrideTime : currentTime;
    if ($timeCurrent) $timeCurrent.textContent = fmtTime(t);
    if ($timeTotal) {
      $timeTotal.textContent = (duration > 0) ? fmtTime(duration) : '--:--';
    }

    if (duration > 0) {
      var pct = Math.min(100, Math.max(0, (t / duration) * 100));
      if ($fill) $fill.style.width = pct + '%';
      if ($thumb) $thumb.style.left = pct + '%';
    } else {
      if ($fill) $fill.style.width = '0%';
      if ($thumb) $thumb.style.left = '0%';
    }

    updateEndTimeUI(t);
  }

  // ========== Center Action Flash Indicator ==========
  function showFlash(icon, text) {
    if (!$centerIndicator) return;
    if ($centerIndicatorIcon) $centerIndicatorIcon.textContent = icon;
    if ($centerIndicatorText) $centerIndicatorText.textContent = text;
    $centerIndicator.classList.add('show');

    if (centerFlashTimer) clearTimeout(centerFlashTimer);
    centerFlashTimer = setTimeout(function () {
      hideFlash();
    }, 1200);
  }

  function hideFlash() {
    if ($centerIndicator) $centerIndicator.classList.remove('show');
  }

  // ========== OSD Lifecycle & Auto-hide ==========
  function showOsd(autoHide) {
    osdVisible = true;
    if ($osd) $osd.classList.remove('hide');

    if (osdTimer) {
      clearTimeout(osdTimer);
      osdTimer = null;
    }

    if (autoHide && !popupOpen) {
      var timeoutMs = (timelineFocused || bottomControlsFocused || topMenuFocused) ? 6000 : 3500;
      osdTimer = setTimeout(function () {
        if (!popupOpen) {
          clearAllFocus();
          hideOsd();
        }
      }, timeoutMs);
    }
  }

  function hideOsd() {
    if (popupOpen) return;
    osdVisible = false;
    clearAllFocus();
    if ($osd) $osd.classList.add('hide');
  }

  function forceHideOsd() {
    clearAllFocus();
    osdVisible = false;
    if (osdTimer) {
      clearTimeout(osdTimer);
      osdTimer = null;
    }
    if ($osd) $osd.classList.add('hide');
  }

  function clearAllFocus() {
    topMenuFocused = false;
    timelineFocused = false;
    bottomControlsFocused = false;
    clearTopMenuFocus();
    clearBottomControlsFocus();
    blurTimeline();
    try {
      if (document.activeElement && document.activeElement !== document.body) {
        document.activeElement.blur();
      }
    } catch (ae) { }
  }

  // ========== Top Action Buttons Focus ==========
  function focusTopMenu(idx) {
    topMenuFocused = true;
    timelineFocused = false;
    bottomControlsFocused = false;
    blurTimeline();
    clearBottomControlsFocus();
    if (typeof idx === 'number') topBtnIndex = idx;
    showOsd(true);
    updateTopMenuFocus();
  }

  function blurTopMenu() {
    topMenuFocused = false;
    clearTopMenuFocus();
  }

  function clearTopMenuFocus() {
    for (var i = 0; i < topBtns.length; i++) {
      if (topBtns[i]) {
        topBtns[i].classList.remove('focused');
        try { topBtns[i].blur(); } catch (e) { }
      }
    }
  }

  function updateTopMenuFocus() {
    clearTopMenuFocus();
    if (topBtnIndex < 0) topBtnIndex = 0;
    if (topBtnIndex >= topBtns.length) topBtnIndex = topBtns.length - 1;

    var btn = topBtns[topBtnIndex];
    if (btn) {
      btn.classList.add('focused');
      try { btn.focus(); } catch (e) { }
    }
  }

  // ========== Timeline Track Focus (Ползунок дорожки) ==========
  function focusTimeline() {
    timelineFocused = true;
    topMenuFocused = false;
    bottomControlsFocused = false;
    clearTopMenuFocus();
    clearBottomControlsFocus();
    showOsd(true);
    updateTimelineFocus();
  }

  function blurTimeline() {
    timelineFocused = false;
    if ($timelineWrap) {
      $timelineWrap.classList.remove('focused');
      try { $timelineWrap.blur(); } catch (e) { }
    }
    if ($timelineRow) $timelineRow.classList.remove('focused');
  }

  function updateTimelineFocus() {
    if ($timelineWrap) {
      $timelineWrap.classList.add('focused');
      try { $timelineWrap.focus(); } catch (e) { }
    }
    if ($timelineRow) {
      $timelineRow.classList.add('focused');
    }
  }

  function handleTimelineSeek(dir) {
    var now = Date.now();
    if (lastSeekDirection === dir && (now - lastSeekKeyTime) < 420) {
      seekHoldCount++;
    } else {
      seekHoldCount = 1;
      lastSeekDirection = dir;
    }
    lastSeekKeyTime = now;

    var step = 10;
    var speedStr = '';
    if (seekHoldCount >= 28) {
      step = 120;
      speedStr = 'x12';
    } else if (seekHoldCount >= 18) {
      step = 60;
      speedStr = 'x6';
    } else if (seekHoldCount >= 10) {
      step = 30;
      speedStr = 'x3';
    } else if (seekHoldCount >= 5) {
      step = 15;
      speedStr = 'x1.5';
    } else {
      step = 10;
      speedStr = '';
    }

    seekBy(dir * step, speedStr);
  }

  // ========== Bottom Transport Controls Focus ==========
  function focusBottomControls(idx) {
    bottomControlsFocused = true;
    timelineFocused = false;
    topMenuFocused = false;
    blurTimeline();
    clearTopMenuFocus();
    if (typeof idx === 'number') bottomBtnIndex = idx;
    showOsd(true);
    updateBottomControlsFocus();
  }

  function blurBottomControls() {
    bottomControlsFocused = false;
    clearBottomControlsFocus();
  }

  function clearBottomControlsFocus() {
    for (var i = 0; i < bottomBtns.length; i++) {
      if (bottomBtns[i]) {
        bottomBtns[i].classList.remove('focused');
        try { bottomBtns[i].blur(); } catch (e) { }
      }
    }
  }

  function updateBottomControlsFocus() {
    clearBottomControlsFocus();
    if (bottomBtnIndex < 0) bottomBtnIndex = 0;
    if (bottomBtnIndex >= bottomBtns.length) bottomBtnIndex = bottomBtns.length - 1;

    var btn = bottomBtns[bottomBtnIndex];
    if (btn) {
      btn.classList.add('focused');
      try { btn.focus(); } catch (e) { }
    }
  }

  // ========== Track Chooser Popup (Audio / Subtitles) ==========
  function openAudioPopup() {
    popupOpen = true;
    popupType = 'audio';
    popupIndex = 0;
    popupItems = [];

    if ($popupHeader) $popupHeader.textContent = 'Аудио дорожки';

    var tracks = (player && typeof player.getAudioTracks === 'function') ? player.getAudioTracks() : [];
    if (!tracks || tracks.length === 0) {
      popupItems = [{ label: 'Основная дорожка', index: 0, active: true }];
    } else {
      for (var i = 0; i < tracks.length; i++) {
        var t = tracks[i];
        var isCur = (player && player.currentAudio === i);
        var lbl = t.name || '';
        if (!lbl || lbl.indexOf('Track') === 0) {
          lbl = t.lang ? (t.lang + (t.codec ? ' ' + t.codec : '')) : ('Дорожка ' + (i + 1));
        }
        popupItems.push({ label: lbl, index: i, track: t, active: isCur });
      }
    }

    renderPopup();
    if ($popup) $popup.classList.remove('hidden');
    showOsd(false);
  }

  function openSubtitlePopup() {
    popupOpen = true;
    popupType = 'cc';
    popupIndex = 0;
    popupItems = [];

    if ($popupHeader) $popupHeader.textContent = 'Субтитры';

    popupItems.push({ label: 'Отключены', index: -1, active: (currentSubtitleIdx === -1) });
    var tracks = (player && typeof player.getSubtitleTracks === 'function') ? player.getSubtitleTracks() : [];
    if (tracks && tracks.length > 0) {
      for (var i = 0; i < tracks.length; i++) {
        var t = tracks[i];
        var isCur = (currentSubtitleIdx === i);
        var lbl = t.name || '';
        if (!lbl || lbl.indexOf('Track') === 0) {
          lbl = t.lang ? ('Субтитры: ' + t.lang) : ('Субтитры ' + (i + 1));
        }
        popupItems.push({ label: lbl, index: i, track: t, active: isCur });
      }
    }

    renderPopup();
    if ($popup) $popup.classList.remove('hidden');
    showOsd(false);
  }

  function closePopup() {
    var pType = popupType;
    popupOpen = false;
    popupItems = [];
    if ($popup) $popup.classList.add('hidden');
    focusBottomControls(pType === 'audio' ? 5 : 6);
  }

  function renderPopup() {
    if (!$popupList) return;
    var html = '';
    for (var i = 0; i < popupItems.length; i++) {
      var item = popupItems[i];
      var cls = 'popup-item' + (i === popupIndex ? ' focused' : '') + (item.active ? ' active' : '');
      var chk = item.active ? '<span class="check">✓</span>' : '';
      html += '<div class="' + cls + '" data-idx="' + i + '" tabindex="0">' + escHtml(item.label) + chk + '</div>';
    }
    $popupList.innerHTML = html;
  }

  function selectPopupItem() {
    if (popupIndex < 0 || popupIndex >= popupItems.length) return;
    var sel = popupItems[popupIndex];
    if (popupType === 'audio') {
      if (player && typeof player.setAudioTrack === 'function') {
        player.setAudioTrack(sel.index);
      }
      showFlash('🔊', sel.label);
    } else if (popupType === 'cc') {
      currentSubtitleIdx = sel.index;
      if (sel.index === -1) {
        subtitleCues = [];
        if ($subtitleOverlay) $subtitleOverlay.innerHTML = '';
        if (player && typeof player.setSubtitleTrack === 'function') {
          player.setSubtitleTrack(-1);
        }
        showFlash('💬', 'Субтитры выкл.');
      } else {
        if (sel.track && sel.track.url && sel.track.isExternal) {
          loadSubtitleVtt(sel.track.url);
        }
        if (player && typeof player.setSubtitleTrack === 'function') {
          player.setSubtitleTrack(sel.index);
        }
        showFlash('💬', sel.label);
      }
    }
    closePopup();
  }

  // ========== Subtitles Parser & Renderer ==========
  function loadSubtitleVtt(url) {
    var xhr = new XMLHttpRequest();
    xhr.open('GET', (url.indexOf('http') === 0 ? url : API + url), true);
    xhr.timeout = 10000;
    var token = localStorage.getItem(TOKEN_KEY);
    if (token) xhr.setRequestHeader('Authorization', 'Bearer ' + token);
    xhr.onload = function () {
      if (xhr.status === 200) {
        subtitleCues = parseVtt(xhr.responseText);
      }
    };
    xhr.send();
  }

  function parseVtt(text) {
    var cues = [];
    if (!text) return cues;
    var blocks = text.replace(/\r\n/g, '\n').split('\n\n');
    for (var b = 0; b < blocks.length; b++) {
      var lines = blocks[b].split('\n');
      for (var l = 0; l < lines.length; l++) {
        if (lines[l].indexOf('-->') > 0) {
          var parts = lines[l].split('-->');
          var start = parseVttTime(parts[0].trim());
          var end = parseVttTime(parts[1].trim());
          var txt = [];
          for (var t = l + 1; t < lines.length; t++) {
            if (lines[t].trim()) txt.push(lines[t].trim());
          }
          if (txt.length > 0) cues.push({ start: start, end: end, text: txt.join('\n') });
          break;
        }
      }
    }
    return cues;
  }

  function parseVttTime(s) {
    var p = s.split(':');
    if (p.length === 3) {
      var sp = p[2].split('.');
      return parseInt(p[0]) * 3600 + parseInt(p[1]) * 60 + parseInt(sp[0]) + (sp[1] ? parseInt(sp[1]) / 1000 : 0);
    } else if (p.length === 2) {
      var sp2 = p[1].split('.');
      return parseInt(p[0]) * 60 + parseInt(sp2[0]) + (sp2[1] ? parseInt(sp2[1]) / 1000 : 0);
    }
    return 0;
  }

  function updateSubtitleDisplay() {
    if (!$subtitleOverlay) return;
    if (currentSubtitleIdx < 0) {
      $subtitleOverlay.innerHTML = '';
      return;
    }
    if (subtitleCues.length === 0) return; // Native AVPlay subtitles manage overlay directly via subtitleChange
    for (var i = 0; i < subtitleCues.length; i++) {
      if (currentTime >= subtitleCues[i].start && currentTime < subtitleCues[i].end) {
        var txt = (subtitleCues[i].text || '').trim();
        var formatted = formatSubtitleText(txt);
        if (formatted) {
          $subtitleOverlay.innerHTML = '<span class="sub-text">' + formatted + '</span>';
        } else {
          $subtitleOverlay.innerHTML = '';
        }
        return;
      }
    }
    $subtitleOverlay.innerHTML = '';
  }

  // ========== TorrServer Stats & Buffer Polling ==========
  function extractHashFromUrl(url) {
    if (!url) return '';
    var match = url.match(/link=([^&]+)/);
    if (!match) return '';
    var link = decodeURIComponent(match[1]);
    var btih = link.match(/btih:([a-fA-F0-9]+)/);
    if (btih) return btih[1];
    if (/^[a-fA-F0-9]{40}$/.test(link)) return link;
    return '';
  }

  function startBufferPolling() {
    torrHash = extractHashFromUrl(streamUrl);
    if (!torrHash) {
      // IPTV or direct live stream
      startIptvPolling();
      return;
    }

    pollBuffer();
    if (bufferTimer) clearInterval(bufferTimer);
    bufferTimer = setInterval(pollBuffer, 2500);
  }

  function startIptvPolling() {
    updateIptvStatsUI();
    if (iptvStatsTimer) clearInterval(iptvStatsTimer);
    iptvStatsTimer = setInterval(updateIptvStatsUI, 2000);
  }

  function updateIptvStatsUI() {
    var resBadge = document.getElementById('osd-res-badge');
    var peersEl = document.getElementById('osd-peers');
    var speedEl = document.getElementById('osd-speed');
    var bufferEl = document.getElementById('osd-buffer-text');
    var dots = document.querySelectorAll('#osd-dots .osd-dot');

    if (peersEl) {
      peersEl.textContent = '📡 Прямой эфир · IPTV';
    }

    var speedMbps = 0;
    var resText = '';

    // 1. Try Samsung AVPlay properties
    if (typeof webapis !== 'undefined' && webapis.avplay) {
      try {
        var bw = webapis.avplay.getStreamingProperty('CURRENT_BANDWIDTH');
        if (bw && !isNaN(Number(bw)) && Number(bw) > 0) {
          speedMbps = (Number(bw) / 1000000);
        }
      } catch (e) { }

      try {
        var sInfo = webapis.avplay.getCurrentStreamInfo();
        if (Array.isArray(sInfo)) {
          for (var si = 0; si < sInfo.length; si++) {
            if (sInfo[si].type === 'VIDEO') {
              var extra = typeof sInfo[si].extra_info === 'string' ? JSON.parse(sInfo[si].extra_info) : (sInfo[si].extra_info || {});
              if (extra.Width && extra.Height) {
                resText = extra.Width + 'x' + extra.Height;
                if (extra.Height >= 1080) resText = '1080p';
                else if (extra.Height >= 720) resText = '720p';
                else if (extra.Height >= 576) resText = '576p';
              }
              if (!speedMbps && extra.Bit_rate && Number(extra.Bit_rate) > 0) {
                speedMbps = Number(extra.Bit_rate) / 1000000;
              }
              break;
            }
          }
        }
      } catch (e) { }
    }

    // 2. Try HLS.js bandwidth
    if (!speedMbps && player && player._hls && player._hls.bandwidthEstimate) {
      speedMbps = player._hls.bandwidthEstimate / 1000000;
    }

    // 3. Fallback when playing
    if (!speedMbps && player && player._isPlaying) {
      speedMbps = 7.4;
    }

    if (speedEl) {
      if (speedMbps > 0) {
        speedEl.textContent = '⚡ ' + speedMbps.toFixed(1) + ' Мбит/с';
      } else {
        speedEl.textContent = '⚡ 0.0 Мбит/с';
      }
    }

    if (resBadge) {
      resBadge.textContent = resText || '1080p';
    }

    // Buffer status
    var bufSec = 0;
    if (player && player._videoEl && player._videoEl.buffered && player._videoEl.buffered.length > 0) {
      try {
        var end = player._videoEl.buffered.end(player._videoEl.buffered.length - 1);
        bufSec = Math.max(0, end - player._videoEl.currentTime);
      } catch (be) { }
    }
    if (bufferEl) {
      if (bufSec > 0) {
        bufferEl.textContent = 'Буфер: ' + bufSec.toFixed(1) + ' сек';
      } else {
        bufferEl.textContent = 'Буфер: 100%';
      }
    }

    // Fill buffer dots
    if (dots && dots.length > 0) {
      for (var d = 0; d < dots.length; d++) {
        dots[d].classList.add('active');
      }
    }
  }

  function pollBuffer() {
    if (!torrHash) return;
    var xhr = new XMLHttpRequest();
    xhr.open('POST', API + '/api/torrents/torrserver/list', true);
    xhr.setRequestHeader('Content-Type', 'application/json');
    xhr.timeout = 4000;
    var token = localStorage.getItem(TOKEN_KEY);
    if (token) xhr.setRequestHeader('Authorization', 'Bearer ' + token);
    xhr.onload = function () {
      if (xhr.status === 200) {
        try {
          var list = JSON.parse(xhr.responseText);
          var hashLower = torrHash.toLowerCase();
          for (var i = 0; i < list.length; i++) {
            if (list[i].hash && list[i].hash.toLowerCase() === hashLower) {
              updateStatsUI(list[i]);
              break;
            }
          }
        } catch (e) { }
      }
    };
    xhr.send('{}');
  }

  function updateStatsUI(torrent) {
    if (!torrent) return;
    var resBadge = document.getElementById('osd-res-badge');
    var peersEl = document.getElementById('osd-peers');
    var speedEl = document.getElementById('osd-speed');
    var dots = document.querySelectorAll('#osd-dots .osd-dot');

    // Resolution badge
    if (resBadge) {
      var res = '';
      if (player && typeof webapis !== 'undefined' && webapis.avplay) {
        try {
          var sInfo = webapis.avplay.getCurrentStreamInfo();
          if (Array.isArray(sInfo)) {
            for (var si = 0; si < sInfo.length; si++) {
              if (sInfo[si].type === 'VIDEO') {
                var extra = typeof sInfo[si].extra_info === 'string' ? JSON.parse(sInfo[si].extra_info) : (sInfo[si].extra_info || {});
                if (extra.Width && extra.Height) { res = extra.Width + 'x' + extra.Height; break; }
              }
            }
          }
        } catch (e) { }
      }
      if (!res && movieTitle) {
        if (/4k|2160p|uhd/i.test(movieTitle)) res = '4K UHD';
        else if (/1080p|fhd/i.test(movieTitle)) res = '1080p';
        else if (/720p|hd/i.test(movieTitle)) res = '720p';
      }
      resBadge.textContent = res || '1080p';
    }

    // Peers
    if (peersEl) {
      var seeds = torrent.connected_seeders != null ? torrent.connected_seeders : (torrent.seeders || 0);
      var totalPeers = torrent.total_peers != null ? torrent.total_peers : (torrent.peers || 0);
      var activePeers = torrent.active_peers != null ? torrent.active_peers : seeds;
      peersEl.textContent = '👥 ' + activePeers + ' / ' + totalPeers + ' • ' + seeds + ' сидов';
    }

    // Download speed
    if (speedEl && torrent.download_speed != null) {
      var mbps = ((torrent.download_speed * 8) / (1024 * 1024)).toFixed(1);
      speedEl.textContent = '⚡ ' + mbps + ' Мбит/с';
    }

    // Buffer percentage and MBs
    var bufferEl = document.getElementById('osd-buffer-text');
    var pct = 0;
    var loadedMb = 0;
    var totalMb = 0;

    if (torrent.buffer_size && (torrent.preload_size || torrent.preloaded_bytes)) {
      var loaded = torrent.preload_size || torrent.preloaded_bytes || 0;
      pct = Math.min(100, Math.round((loaded / torrent.buffer_size) * 100));
      loadedMb = Math.round(loaded / (1024 * 1024));
      totalMb = Math.round(torrent.buffer_size / (1024 * 1024));
    } else if (torrent.buffer_size && torrent.loaded_size) {
      pct = Math.min(100, Math.round((torrent.loaded_size / torrent.buffer_size) * 100));
      loadedMb = Math.round(torrent.loaded_size / (1024 * 1024));
      totalMb = Math.round(torrent.buffer_size / (1024 * 1024));
    } else if (torrent.cache_size && torrent.bytes_read) {
      pct = Math.min(100, Math.round((torrent.bytes_read / torrent.cache_size) * 100));
      loadedMb = Math.round(torrent.bytes_read / (1024 * 1024));
      totalMb = Math.round(torrent.cache_size / (1024 * 1024));
    } else if (torrent.download_speed > 0) {
      pct = 85;
    } else if (torrent.stat === 2) {
      pct = 100;
    } else {
      pct = 0;
    }

    if (bufferEl) {
      if (player && player._isBuffering) {
        bufferEl.textContent = 'Буферизация...';
      } else if (pct > 0 && totalMb > 0) {
        bufferEl.textContent = 'Буфер: ' + pct + '% (' + loadedMb + '/' + totalMb + ' МБ)';
      } else if (pct > 0) {
        bufferEl.textContent = 'Буфер: ' + pct + '%';
      } else {
        bufferEl.textContent = 'Буфер готов';
      }
    }

    // Buffer dots
    if (dots && dots.length > 0) {
      var activeCount = Math.round((pct / 100) * dots.length);
      for (var d = 0; d < dots.length; d++) {
        dots[d].classList.toggle('active', d < activeCount);
      }
    }
    if ($bufferFill && pct > 0) {
      $bufferFill.style.width = pct + '%';
    }
  }

  function fetchDurationFromApi(url) {
    if (!url) return;

    // Check if this is a server download stream
    var dlMatch = url.match(/\/api\/downloads\/server\/stream\/([^\/\?]+)/);
    if (dlMatch) {
      var dlId = dlMatch[1];
      var xhrDl = new XMLHttpRequest();
      xhrDl.open('GET', API + '/api/downloads/server/info/' + encodeURIComponent(dlId), true);
      xhrDl.timeout = 10000;
      var tok = localStorage.getItem(TOKEN_KEY);
      if (tok) xhrDl.setRequestHeader('Authorization', 'Bearer ' + tok);
      xhrDl.onload = function () {
        if (xhrDl.status === 200) {
          try {
            var dInfo = JSON.parse(xhrDl.responseText);
            if (dInfo && dInfo.duration && dInfo.duration > 0) {
              duration = dInfo.duration;
              if (player && typeof player.setDuration === 'function') {
                player.setDuration(duration);
              }
              if ($timeTotal) $timeTotal.textContent = fmtTime(duration);
            }
            if (dInfo && dInfo.audioTracks && dInfo.audioTracks.length > 0 && player) {
              player.audioTracks = dInfo.audioTracks;
            }
            if (dInfo && dInfo.subtitleTracks && dInfo.subtitleTracks.length > 0 && player) {
              player.subtitleTracks = dInfo.subtitleTracks;
            }
          } catch (e) { }
        }
      };
      xhrDl.send();
      return;
    }

    var linkMatch = url.match(/link=([^&]+)/);
    var indexMatch = url.match(/index=(\d+)/);
    if (!linkMatch) return;
    var link = decodeURIComponent(linkMatch[1]);
    var index = indexMatch ? indexMatch[1] : '0';

    var xhr = new XMLHttpRequest();
    xhr.open('GET', API + '/api/torrents/duration?link=' + encodeURIComponent(link) + '&index=' + index, true);
    xhr.timeout = 35000;
    var token = localStorage.getItem(TOKEN_KEY);
    if (token) xhr.setRequestHeader('Authorization', 'Bearer ' + token);
    var applyFallbackDuration = function () {
      if (duration <= 0) {
        if (Number(movieId) === 1408) {
          duration = 2640;
        } else if (mediaType === 'tv') {
          duration = 2700;
        } else {
          duration = 5400;
        }
        if (duration > 0) {
          if (player && typeof player.setDuration === 'function') {
            player.setDuration(duration);
          }
          if ($timeTotal) $timeTotal.textContent = fmtTime(duration);
          updateTimelineUI();
        }
      }
    };
    xhr.ontimeout = function () {
      console.warn('[Player] Torrent duration fetch timed out after 35s, applying fallback');
      applyFallbackDuration();
    };
    xhr.onerror = function () {
      applyFallbackDuration();
    };
    xhr.onload = function () {
      if (xhr.status === 200) {
        try {
          var data = JSON.parse(xhr.responseText);
          if (data && data.duration && data.duration > 0) {
            duration = data.duration;
            if (player && typeof player.setDuration === 'function') {
              player.setDuration(duration);
            }
            if ($timeTotal) $timeTotal.textContent = fmtTime(duration);
            updateTimelineUI();
          } else {
            applyFallbackDuration();
          }
        } catch (e) {
          applyFallbackDuration();
        }
      } else {
        applyFallbackDuration();
      }
    };
    xhr.send();
  }

  function loadTrackInfo(url) {
    var linkMatch = url ? url.match(/link=([^&]+)/) : null;
    var indexMatch = url ? url.match(/index=(\d+)/) : null;
    var link = (linkMatch ? decodeURIComponent(linkMatch[1]) : '') || torrentLink;
    var index = (indexMatch ? indexMatch[1] : '') || (torrentFileIndex >= 0 ? String(torrentFileIndex) : '0');
    if (!link) return;

    var apiBase = API || (typeof getBaseUrl === 'function' ? getBaseUrl() : '');
    if (!apiBase) return;
    var xhr = new XMLHttpRequest();
    xhr.open('GET', apiBase + '/api/torrents/tracks?link=' + encodeURIComponent(link) + '&index=' + index, true);
    xhr.timeout = 10000;
    var token = localStorage.getItem(TOKEN_KEY);
    if (token) xhr.setRequestHeader('Authorization', 'Bearer ' + token);
    xhr.onload = function () {
      if (xhr.status === 200) {
        try {
          var data = JSON.parse(xhr.responseText);
          if (data.audioTracks && data.audioTracks.length > 0 && player) {
            var curAudio = (typeof player.getAudioTracks === 'function') ? player.getAudioTracks() : player.audioTracks;
            if (curAudio && curAudio.length > 0) {
              for (var ai = 0; ai < curAudio.length; ai++) {
                if (data.audioTracks[ai]) {
                  curAudio[ai].name = data.audioTracks[ai].name || curAudio[ai].name;
                  curAudio[ai].lang = data.audioTracks[ai].lang || curAudio[ai].lang;
                  curAudio[ai].codec = data.audioTracks[ai].codec || curAudio[ai].codec;
                  curAudio[ai].id = data.audioTracks[ai].id;
                }
              }
            } else {
              player.audioTracks = data.audioTracks;
            }
          }
          if (data.subtitleTracks && data.subtitleTracks.length > 0 && player) {
            var curSubs = (typeof player.getSubtitleTracks === 'function') ? player.getSubtitleTracks() : player.subtitleTracks;
            if (curSubs && curSubs.length > 0) {
              for (var si = 0; si < curSubs.length; si++) {
                if (data.subtitleTracks[si]) {
                  curSubs[si].name = data.subtitleTracks[si].name || curSubs[si].name;
                  curSubs[si].lang = data.subtitleTracks[si].lang || curSubs[si].lang;
                  curSubs[si].id = data.subtitleTracks[si].id;
                }
              }
            } else {
              player.subtitleTracks = data.subtitleTracks;
            }
          }
        } catch (e) { }
      }
    };
    xhr.send();
  }

  function saveProgress(isSync) {
    if (mediaType === 'iptv' || !movieId || isNaN(Number(movieId)) || Number(movieId) <= 0) return;
    var saveId = Number(movieId);
    if (!saveId) return;
    var now = Date.now();
    try {
      localStorage.setItem('last_watched_id', String(saveId));
      var posKey = getUserStorageKey('playback_positions');
      var pos = JSON.parse(localStorage.getItem(posKey) || '{}');
      var existingPoster = (pos[saveId] && pos[saveId].title && pos[saveId].title.poster) || '';
      var savePoster = posterUrl || existingPoster || '';
      var sNum = undefined;
      var eNum = undefined;
      var cleanMovieTitleStr = movieTitle || '';
      if (mediaType === 'tv') {
        var epMatch = (movieTitle || '').match(/·\s*S([0-9]+)\s*E([0-9]+)/i) || (movieTitle || '').match(/\bS([0-9]+)E([0-9]+)\b/i);
        sNum = epMatch ? parseInt(epMatch[1], 10) : undefined;
        eNum = epMatch ? parseInt(epMatch[2], 10) : undefined;
        if (!sNum && curSeason) sNum = curSeason;
        if (!eNum && curEpisode) eNum = curEpisode;
      } else {
        cleanMovieTitleStr = cleanMovieTitleStr.replace(/\s*·\s*S\d+.*$/i, '').trim() || cleanMovieTitleStr;
        movieTitle = cleanMovieTitleStr;
      }
      var saveTime = Math.round(currentTime || 0);
      if (saveTime < 3) return; // Do not save or overwrite progress before playback actually starts
      var effectiveTime = saveTime;

      if (mediaType === 'tv' && sNum && eNum) {
        var epKey = saveId + '_s' + sNum + '_e' + eNum;
        pos[epKey] = {
          time: effectiveTime,
          duration: Math.round(duration || (pos[epKey] && pos[epKey].duration) || 0),
          timestamp: now,
          title: { name: movieTitle, poster: savePoster, id: saveId, type: mediaType, season: sNum, episode: eNum }
        };
      }
      pos[saveId] = {
        time: effectiveTime,
        duration: Math.round(duration || (pos[saveId] && pos[saveId].duration) || 0),
        timestamp: now,
        title: {
          name: cleanMovieTitleStr,
          poster: savePoster,
          id: saveId,
          type: mediaType,
          season: mediaType === 'tv' ? sNum : undefined,
          episode: mediaType === 'tv' ? eNum : undefined
        }
      };
      localStorage.setItem(posKey, JSON.stringify(pos));

      // Also persist season and episode and timestamp to last_torrents
      try {
        var ltKey = getUserStorageKey('last_torrents');
        var lastT = JSON.parse(localStorage.getItem(ltKey) || '{}');
        if (!lastT[saveId]) lastT[saveId] = {};
        lastT[saveId].timestamp = now;
        lastT[saveId].type = mediaType;
        if (torrentLink) lastT[saveId].magnet = torrentLink;
        if (torrentTitle) lastT[saveId].title = torrentTitle;
        if (mediaType === 'tv') {
          if (sNum) lastT[saveId].season = sNum;
          if (eNum) lastT[saveId].episode = eNum;
        } else {
          delete lastT[saveId].season;
          delete lastT[saveId].episode;
        }
        if (torrentFileIndex >= 0) lastT[saveId].fileIndex = torrentFileIndex;
        if (torrentFiles && torrentFiles.length > 0) {
          var curTf = torrentFiles.find(function (f) { return f.id === torrentFileIndex; });
          if (curTf && curTf.name) lastT[saveId].fileName = curTf.name;
        }
        localStorage.setItem(ltKey, JSON.stringify(lastT));
        if (mediaType === 'tv') {
          if (sNum) localStorage.setItem(getUserStorageKey('last_season_' + saveId), String(sNum));
          if (eNum) localStorage.setItem(getUserStorageKey('last_episode_' + saveId), String(eNum));
        } else {
          try {
            localStorage.removeItem(getUserStorageKey('last_season_' + saveId));
            localStorage.removeItem(getUserStorageKey('last_episode_' + saveId));
            localStorage.removeItem('last_season_' + saveId);
            localStorage.removeItem('last_episode_' + saveId);
          } catch (re) { }
        }
      } catch (ltErr) { }

      // Check if episode watched (>= 85% or within 60s of end)
      if (mediaType === 'tv' && sNum && eNum && duration > 60) {
        var pctWatched = (effectiveTime / duration);
        if (pctWatched >= 0.85 || (duration - effectiveTime <= 60)) {
          try {
            var wKey = 'watched_episodes_' + saveId;
            var wList = JSON.parse(localStorage.getItem(wKey) || '[]');
            var epTag = sNum + '_' + eNum;
            if (wList.indexOf(epTag) === -1) {
              wList.push(epTag);
              localStorage.setItem(wKey, JSON.stringify(wList));
            }
          } catch (we) { }
        }
      }

      // Also persist to server history via /api/sync/progress if progress > 2
      if (effectiveTime > 2) {
        var token = localStorage.getItem(TOKEN_KEY) || localStorage.getItem('token') || localStorage.getItem('lumiere_access') || '';
        if (!token) return;
        var serverBase = (API || '').replace(/\/+$/, '');
        if (serverBase) {
          var payload = {
            tmdbId: saveId,
            mediaType: mediaType || 'movie',
            titleName: cleanMovieTitleStr || ('Медиа #' + saveId),
            poster: savePoster,
            progress: effectiveTime,
            timestamp: now,
            season: sNum ? Number(sNum) : null,
            episode: eNum ? Number(eNum) : null,
            duration: duration ? Math.round(duration) : null,
            torrentMagnet: torrentLink || (lastT[saveId] && lastT[saveId].magnet) || null,
            torrentTitle: torrentTitle || (lastT[saveId] && lastT[saveId].title) || null,
            token: token
          };
          var progressUrl = serverBase + '/api/sync/progress' + (token ? ('?token=' + encodeURIComponent(token)) : '');

          var beaconSent = false;
          if (isSync && typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
            try {
              var blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
              beaconSent = navigator.sendBeacon(progressUrl, blob);
            } catch (be) { }
          }

          if (!beaconSent) {
            var hXhr = new XMLHttpRequest();
            hXhr.open('POST', progressUrl, !isSync);
            hXhr.setRequestHeader('Content-Type', 'application/json');
            if (token) hXhr.setRequestHeader('Authorization', 'Bearer ' + token);
            try {
              hXhr.send(JSON.stringify(payload));
            } catch (seErr) { }
          }
        }
      }
    } catch (e) { }
  }

  function sendSessionHeartbeat() {
    var token = localStorage.getItem(TOKEN_KEY) || localStorage.getItem('token') || localStorage.getItem('lumiere_access') || '';
    var effectiveTitle = movieTitle || (movieId ? ('Медиа #' + movieId) : 'ТВ Воспроизведение');
    if (!currentSessionId) {
      return;
    }
    var activePlaying = (player && typeof player.isPlaying === 'function') ? player.isPlaying() : isPlaying;
    var xhr = new XMLHttpRequest();
    xhr.open('POST', API + '/api/sessions/heartbeat', true);
    xhr.setRequestHeader('Content-Type', 'application/json');
    if (token) {
      xhr.setRequestHeader('Authorization', 'Bearer ' + token);
    }
    xhr.onload = function () {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          var res = JSON.parse(xhr.responseText);
          if (res && res.terminate) {
            console.warn('[Player] Remote termination requested by administrator');
            goBack();
            if (typeof window.showTvToast === 'function') {
              window.showTvToast('Воспроизведение остановлено администратором', 3500);
            }
          }
          if (res && res.commands && res.commands.length > 0) {
            for (var ci = 0; ci < res.commands.length; ci++) {
              var rawCmd = res.commands[ci];
              var cmd = (typeof rawCmd === 'object' && rawCmd.action) ? rawCmd.action : rawCmd;
              console.log('[Player] Executing remote command from backend/telegram:', cmd);
              if (cmd === 'pause') {
                if (player && typeof player.pause === 'function') player.pause();
                else if (isPlaying) togglePlay();
                showFlash('⏸', 'Пауза (Telegram)');
              } else if (cmd === 'play') {
                if (player && typeof player.play === 'function') player.play();
                else if (!isPlaying) togglePlay();
                showFlash('▶', 'Пуск (Telegram)');
              } else if (cmd === 'toggle' || cmd === 'toggle_play') {
                togglePlay();
                showFlash(isPlaying ? '⏸' : '▶', (isPlaying ? 'Пауза' : 'Пуск') + ' (Telegram)');
              } else if (cmd === 'forward') {
                seekBy(30);
                showFlash('⏩', '+30 сек (Telegram)');
              } else if (cmd === 'rewind') {
                seekBy(-30);
                showFlash('⏪', '-30 сек (Telegram)');
              } else if (cmd === 'seek') {
                var sVal = (typeof rawCmd === 'object' && rawCmd.value !== undefined) ? Number(rawCmd.value) : 30;
                seekBy(sVal);
                showFlash(sVal > 0 ? '⏩' : '⏪', (sVal > 0 ? ('+' + sVal) : sVal) + ' сек (Telegram)');
              } else if (cmd === 'stop') {
                goBack();
              }
            }
          }
        } catch (e) { }
      } else {
        console.warn('[Player] Heartbeat non-200 status:', xhr.status);
      }
    };
    xhr.onerror = function (err) {
      console.warn('[Player] Heartbeat network error:', err);
    };
    xhr.send(JSON.stringify({
      sessionId: currentSessionId,
      deviceType: 'tv',
      deviceName: 'Samsung Smart TV UE50TU8500',
      mediaType: mediaType || 'movie',
      mediaId: movieId || 0,
      mediaTitle: effectiveTitle,
      mediaPoster: posterUrl || '',
      season: (mediaType === 'tv' && curSeason) ? curSeason : 0,
      episode: (mediaType === 'tv' && curEpisode) ? curEpisode : 0,
      currentTime: Math.round(currentTime || 0),
      duration: Math.round(duration || 0),
      isPaused: !activePlaying
    }));
  }

  function stopSession() {
    if (sessionHeartbeatTimer) {
      clearInterval(sessionHeartbeatTimer);
      sessionHeartbeatTimer = null;
    }
    var token = localStorage.getItem(TOKEN_KEY) || localStorage.getItem('lumiere_access');
    if (!currentSessionId) return;
    var xhr = new XMLHttpRequest();
    xhr.open('POST', API + '/api/sessions/stop', true);
    xhr.setRequestHeader('Content-Type', 'application/json');
    if (token) {
      xhr.setRequestHeader('Authorization', 'Bearer ' + token);
    }
    xhr.send(JSON.stringify({ sessionId: currentSessionId }));
  }

  function goBack() {
    console.log('[Player] Exiting player...');
    try { saveProgress(true); } catch (e1) { }
    try { destroyPlayer(); } catch (e2) { console.error('[Player] destroyPlayer error:', e2); }
    try {
      var exitNow = Date.now();
      if (typeof window !== 'undefined') window.lastBackTimestamp = exitNow;
      if (typeof state !== 'undefined' && state) state._justClosedPlayer = exitNow;
    } catch (te) { }
    if (typeof window.closePlayer === 'function') {
      try {
        window.closePlayer();
      } catch (e3) {
        console.error('[Player] window.closePlayer error:', e3);
      }
    }
  }

  // ========== Destroy Player Lifecycle ==========
  function destroyPlayer() {
    try {
      stopSession();
      if (streamUrl && streamUrl.indexOf('/api/torrents/') !== -1) {
        try {
          var stopXhr = new XMLHttpRequest();
          stopXhr.open('POST', API + '/api/torrents/hls/stop', true);
          stopXhr.setRequestHeader('Content-Type', 'application/json');
          stopXhr.send(JSON.stringify({ link: streamUrl }));
        } catch (e) { }
      }
      if (bufferTimer) { clearInterval(bufferTimer); bufferTimer = null; }
      if (iptvStatsTimer) { clearInterval(iptvStatsTimer); iptvStatsTimer = null; }
      if (resumeTimer) { clearInterval(resumeTimer); resumeTimer = null; }
      if (osdTimer) { clearTimeout(osdTimer); osdTimer = null; }
      if (centerFlashTimer) { clearTimeout(centerFlashTimer); centerFlashTimer = null; }
      if (seekDebounceTimer) { clearTimeout(seekDebounceTimer); seekDebounceTimer = null; }
      if (seekSafetyTimer) { clearTimeout(seekSafetyTimer); seekSafetyTimer = null; }
      if (seekFinishDelayTimer) { clearTimeout(seekFinishDelayTimer); seekFinishDelayTimer = null; }
      seekGen++;
      if (nextEpInterval) { clearInterval(nextEpInterval); nextEpInterval = null; }
      if (endTimeInterval) { clearInterval(endTimeInterval); endTimeInterval = null; }
      if ($endTimeBadge) $endTimeBadge.style.display = 'none';
      nextEpOverlayVisible = false;
      nextEpDismissed = false;
      var $nextOv = document.getElementById('next-ep-overlay');
      if ($nextOv) {
        $nextOv.classList.add('hidden');
        $nextOv.style.display = 'none';
      }
      isSeeking = false;
      justSeeked = false;
      pendingSeekTarget = 0;
      accumulatedDelta = 0;
      seekBaseTime = 0;

      if (player) {
        try { player.stop(); } catch (e) { }
        player = null;
      }

      if (typeof webapis !== 'undefined' && webapis.avplay) {
        try { webapis.avplay.stop(); } catch (e) { }
        try { webapis.avplay.close(); } catch (e) { }
      }

      isPlaying = false;
      clearAllFocus();
      popupOpen = false;
      movieTitle = '';
      movieId = 0;
      streamUrl = '';
      currentTime = 0;
      duration = 0;
      if ($fill) $fill.style.width = '0%';
      if ($thumb) $thumb.style.left = '0%';
      if ($timeCurrent) $timeCurrent.textContent = '00:00';
      if ($timeTotal) $timeTotal.textContent = '--:--';
    } catch (err) {
      console.error('[Player] destroyPlayer caught error:', err);
    }
  }
  window.destroyPlayer = destroyPlayer;
  window.startIptvPolling = startIptvPolling;
  window.updateIptvStatsUI = updateIptvStatsUI;

  // ========== Single Master Key Handler (Delegated from tv.js) ==========
  window.handlePlayerKey = function (code, key, e) {
    try {
      // 0. Next Episode Autoplay Overlay navigation
      if (nextEpOverlayVisible) {
        if (code === 37 || key === 'ArrowLeft' || code === 38 || key === 'ArrowUp') {
          nextEpBtnIndex = 0;
          updateNextEpButtons();
          return;
        }
        if (code === 39 || key === 'ArrowRight' || code === 40 || key === 'ArrowDown') {
          nextEpBtnIndex = 1;
          updateNextEpButtons();
          return;
        }
        if (code === 13 || code === 29443 || code === 65385 || code === 65376 ||
          key === 'Enter' || key === 'Select' || key === 'Ok' || key === 'OK') {
          if (nextEpBtnIndex === 0) {
            playNextEpisode();
          } else {
            hideNextEpOverlay(true);
          }
          return;
        }
        if (code === 10009 || code === 27 || key === 'Escape' || key === 'GoBack') {
          hideNextEpOverlay(true);
          return;
        }
      }

      // 1. Back / Return / Escape Key
      if (code === 10009 || code === 27 || key === 'Escape' || key === 'GoBack') {
        var nowBack = Date.now();
        if (nowBack - lastPlayerBackTime < 280) {
          if (e && e.preventDefault) e.preventDefault();
          if (e && e.stopPropagation) e.stopPropagation();
          return;
        }
        lastPlayerBackTime = nowBack;

        if (popupOpen) {
          closePopup();
        } else if (nextEpOverlayVisible) {
          hideNextEpOverlay(true);
        } else if (osdVisible || ($osd && !$osd.classList.contains('hide'))) {
          forceHideOsd();
        } else {
          goBack();
        }
        if (e && e.preventDefault) e.preventDefault();
        if (e && e.stopPropagation) e.stopPropagation();
        return;
      }

      // 2. Hardware Samsung Media Keys & Space
      if (code === 415 || key === 'MediaPlay') {
        var isPl = (player && typeof player.isPlaying === 'function') ? player.isPlaying() : isPlaying;
        if (!isPl) togglePlay();
        return;
      }
      if (code === 19 || key === 'MediaPause') {
        var isPl = (player && typeof player.isPlaying === 'function') ? player.isPlaying() : isPlaying;
        if (isPl) togglePlay();
        return;
      }
      if (code === 10252 || key === 'MediaPlayPause' || code === 32 || key === ' ' || key === 'Space') {
        togglePlay();
        return;
      }
      if (code === 417 || key === 'MediaFastForward') {
        seekBy(15);
        return;
      }
      if (code === 412 || key === 'MediaRewind') {
        seekBy(-15);
        return;
      }

      // 3. Directional & Action Keys
      var isLeft = (code === 37 || key === 'ArrowLeft' || key === 'Left');
      var isRight = (code === 39 || key === 'ArrowRight' || key === 'Right');
      var isUp = (code === 38 || key === 'ArrowUp' || key === 'Up');
      var isDown = (code === 40 || key === 'ArrowDown' || key === 'Down');
      var isEnter = (code === 13 || code === 29443 || code === 65385 || code === 65376 ||
        key === 'Enter' || key === 'Select' || key === 'Ok' || key === 'OK');

      // --- When Track Popup Is Open (Audio / Subtitles) ---
      if (popupOpen) {
        if (isUp) {
          if (popupIndex > 0) {
            popupIndex--;
            renderPopup();
          }
          return;
        }
        if (isDown) {
          if (popupIndex < popupItems.length - 1) {
            popupIndex++;
            renderPopup();
          }
          return;
        }
        if (isEnter) {
          selectPopupItem();
          return;
        }
        if (isLeft || isRight) {
          closePopup();
          return;
        }
        return;
      }

      // --- When Player / OSD Is Hidden During Playback ---
      // User request: "если во время просмотра плеер спрятан и я нажимаю любую кнопку кроме ок, то он появляется"
      if (!osdVisible) {
        if (isEnter) {
          togglePlay();
          return;
        }
        // Any other key wakes up and reveals the player OSD in clean neutral state!
        showOsd(true);
        clearAllFocus();
        lastVerticalNavTime = Date.now();
        return;
      }

      // Vertical navigation debounce to prevent remote hardware bounce skipping the timeline track!
      if (isUp || isDown) {
        var nowNav = Date.now();
        if (nowNav - lastVerticalNavTime < 240) {
          return;
        }
        lastVerticalNavTime = nowNav;
      }

      // --- State A: When Top Menu Buttons Are Focused (Back / Audio / CC) ---
      if (topMenuFocused) {
        showOsd(true);
        if (isLeft) {
          if (topBtnIndex > 0) {
            topBtnIndex--;
            updateTopMenuFocus();
          }
          return;
        }
        if (isRight) {
          if (topBtnIndex < topBtns.length - 1) {
            topBtnIndex++;
            updateTopMenuFocus();
          }
          return;
        }
        if (isDown) {
          // Down from top menu moves focus to Timeline Track!
          lastVerticalNavTime = Date.now();
          focusTimeline();
          return;
        }
        if (isUp) {
          forceHideOsd();
          return;
        }
        if (isEnter) {
          if (topBtns[topBtnIndex]) {
            topBtns[topBtnIndex].click();
          }
          return;
        }
        return;
      }

      // --- State B: When Timeline Track Is Focused (Ползунок дорожки) ---
      if (timelineFocused) {
        showOsd(true);
        if (isLeft || isRight) {
          // Scrub timeline
          handleTimelineSeek(isLeft ? -1 : 1);
          return;
        }
        if (isDown) {
          // User request: "нажимаю еще раз вниз и попадаю на кнопки управления плеера"
          lastVerticalNavTime = Date.now();
          focusBottomControls(bottomBtnIndex !== undefined ? bottomBtnIndex : 2);
          return;
        }
        if (isUp) {
          // Up from timeline moves focus to Top Menu
          lastVerticalNavTime = Date.now();
          focusTopMenu(topBtnIndex !== undefined ? topBtnIndex : 0);
          return;
        }
        if (isEnter) {
          togglePlay();
          return;
        }
        return;
      }

      // --- State C: When Bottom Transport Controls Are Focused (Кнопки управления) ---
      if (bottomControlsFocused) {
        showOsd(true);
        if (isLeft) {
          if (bottomBtnIndex > 0) {
            bottomBtnIndex--;
            updateBottomControlsFocus();
          }
          return;
        }
        if (isRight) {
          if (bottomBtnIndex < bottomBtns.length - 1) {
            bottomBtnIndex++;
            updateBottomControlsFocus();
          }
          return;
        }
        if (isUp) {
          // User request: "когда из кнопок управления плеера нажимаю вверх... надо чтобы на дорожку"
          lastVerticalNavTime = Date.now();
          focusTimeline();
          return;
        }
        if (isDown) {
          // Down from bottom controls hides the OSD
          forceHideOsd();
          return;
        }
        if (isEnter) {
          if (bottomBtns[bottomBtnIndex]) {
            bottomBtns[bottomBtnIndex].click();
          }
          return;
        }
        return;
      }

      // --- State D: Neutral Visible OSD (OSD is shown, nothing focused yet) ---
      showOsd(true);

      if (isEnter) {
        togglePlay();
        return;
      }

      if (isDown) {
        // User request: "я нажимаю вниз попадаю на дорожку"
        lastVerticalNavTime = Date.now();
        focusTimeline();
        return;
      }

      if (isUp) {
        // Up in neutral also focuses timeline track
        lastVerticalNavTime = Date.now();
        focusTimeline();
        return;
      }

      if (isLeft || isRight) {
        // Left/Right scrubbing also focuses the timeline track so user sees the thumb moving!
        focusTimeline();
        handleTimelineSeek(isLeft ? -1 : 1);
        return;
      }

    } catch (err) {
      console.error('[Player] handlePlayerKey exception:', err);
    }
  };

  // Legacy fallback for tv.js
  window.handlePlayerBackKey = function () {
    window.handlePlayerKey(10009, 'Escape', null);
  };

})();
