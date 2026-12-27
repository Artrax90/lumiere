import { useState, useCallback, useRef, useEffect } from 'react';

import type { Title, Episode } from '@/api/client';
import { useTrending } from '@/hooks/useTrending';
import { useAuth } from '@/contexts/AuthContext';
import { syncClient, getScopedItem, setScopedItem } from '@/api/sync';
import { useGlobalDragScroll } from '@/hooks/useGlobalDragScroll';
import { serverFetch } from '@/api/server';
import ServerSetup from '@/components/ServerSetup';
import { isTizen, isTV } from '@/hooks/usePlatform';
import TvNav from '@/tv/TvNav';
import TvHome from '@/tv/TvHome';
import TvPlayer from '@/tv/TvPlayer';
import { useFocus, type FocusableElement } from '@/tv/useFocus';

const tv = isTizen();
const isTvDevice = isTV();

// Save playback position to user-scoped localStorage with timestamp and title info
function savePlaybackPosition(titleId: number, time: number, title?: Title) {
  try {
    const raw = getScopedItem('playback_positions');
    const positions = JSON.parse(raw || '{}');
    const entry: any = { time, timestamp: Date.now() };
    if (title) {
      const epMatch = (title.name || '').match(/·\s*S([0-9]+)\s*E([0-9]+)/i) || (title.name || '').match(/\bS([0-9]+)E([0-9]+)\b/i);
      const sNum = epMatch ? parseInt(epMatch[1], 10) : undefined;
      const eNum = epMatch ? parseInt(epMatch[2], 10) : undefined;
      entry.title = {
        id: title.id,
        name: title.name,
        poster: title.poster,
        backdrop: title.backdrop,
        year: title.year,
        type: title.type,
        genres: title.genres || [],
        season: sNum,
        episode: eNum,
      };
    }
    // Clean up any legacy subkeys like 456_s37_e1
    for (const k of Object.keys(positions)) {
      if (k.startsWith(`${titleId}_s`) || k.startsWith(`${titleId}_`) || k.includes('_')) {
        delete positions[k];
      }
    }
    positions[titleId] = entry;
    setScopedItem('playback_positions', JSON.stringify(positions));
    window.dispatchEvent(new CustomEvent('playback-positions-synced'));

    // Also push progress to server immediately
    serverFetch('/api/sync/progress', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tmdbId: titleId,
        mediaType: title?.type || 'movie',
        titleName: title?.name || '',
        poster: title?.poster || '',
        progress: Math.floor(time),
        timestamp: Date.now(),
      }),
    }).catch(() => {});
  } catch {}
}

// Get playback position from user-scoped localStorage
function getPlaybackPosition(titleId: number): number {
  try {
    const raw = getScopedItem('playback_positions');
    const positions = JSON.parse(raw || '{}');
    const entry = positions[titleId];
    return typeof entry === 'object' ? entry.time : (entry || 0);
  } catch {
    return 0;
  }
}

// Get all playback positions with timestamps and title info
export function getPlaybackPositions(): Record<number, { time: number; timestamp: number; title?: Title }> {
  try {
    const rawStr = getScopedItem('playback_positions');
    const raw = JSON.parse(rawStr || '{}');
    const result: Record<number, { time: number; timestamp: number; title?: Title }> = {};
    for (const [id, value] of Object.entries(raw)) {
      if (typeof value === 'object' && value !== null) {
        result[Number(id)] = value as { time: number; timestamp: number; title?: Title };
      } else {
        // Legacy format: just a number
        result[Number(id)] = { time: value as number, timestamp: 0 };
      }
    }
    return result;
  } catch {
    return {};
  }
}

import AmbientBackground from '@/components/AmbientBackground';
import TopNav, { type NavSection } from '@/components/TopNav';
import LoginView from '@/components/LoginView';
import SetupView from '@/components/SetupView';
import Home from '@/components/Home';
import MovieDetails from '@/components/MovieDetails';
import SearchView from '@/components/SearchView';
import Player from '@/components/Player';
import SettingsView from '@/components/SettingsView';
import CollectionsView from '@/components/CollectionsView';
import MoviesLibrary from '@/components/MoviesLibrary';
import TVShows from '@/components/TVShows';
import EpisodeDetails from '@/components/EpisodeDetails';
import AnimeView from '@/components/AnimeView';
import ProfileView from '@/components/ProfileView';
import DownloadManager from '@/components/DownloadManager';
import NotificationsView from '@/components/NotificationsView';
import IPTVView from '@/components/IPTVView';
import MyView from '@/components/MyView';

import { useAppRoute, type AppRoute } from '@/hooks/useAppRoute';
import { apiFetch } from '@/api/client';
import { isWeb } from '@/hooks/usePlatform';
import { useTvSpatialNav } from '@/hooks/useTvSpatialNav';

type Mood = 'warm' | 'cool' | 'neutral' | 'tension' | 'playful' | 'organic';

export default function App() {
  useGlobalDragScroll();
  useTvSpatialNav();
  const { user, loading, needsSetup, serverReady, connectionError, confirmServer } = useAuth();

  useEffect(() => {
    if (isTV()) {
      document.documentElement.classList.add('is-tv');
    }
  }, []);

  const handleRoutePopState = useCallback((newRoute: AppRoute) => {
    setSection(newRoute.section);
    if (!newRoute.id) {
      setSelectedTitle(null);
      setSelectedShow(null);
      setSelectedEpisode(null);
    } else if (newRoute.section === 'movies') {
      setSelectedShow(null);
      setSelectedEpisode(null);
      apiFetch<Title>(`/api/movies/${newRoute.id}`)
        .then((m) => setSelectedTitle(m))
        .catch(() => {});
    } else if (newRoute.section === 'shows') {
      setSelectedTitle(null);
      setSelectedEpisode(null);
      apiFetch<Title>(`/api/tv/${newRoute.id}`)
        .then((s) => setSelectedShow(s))
        .catch(() => {});
    }
  }, []);

  const { route, pushRoute, replaceRoute } = useAppRoute(handleRoutePopState);
  const [section, setSection] = useState<NavSection>(() => route.section);
  const [selectedTitle, setSelectedTitle] = useState<Title | null>(null);
  const [selectedShow, setSelectedShow] = useState<Title | null>(null);
  const [selectedSeason, setSelectedSeason] = useState<number>(1);
  const [selectedEpisode, setSelectedEpisode] = useState<Episode | null>(null);
  const [activeEpisodeId, setActiveEpisodeId] = useState<string | null>(null);
  const [playing, setPlaying] = useState<Title | null>(null);
  const [playingExternalSubs, setPlayingExternalSubs] = useState<any[]>([]);
  const [mood, setMood] = useState<Mood>('warm');
  const [tvNavFocused, setTvNavFocused] = useState<string | null>(null);
  const [selectedCollectionId, setSelectedCollectionId] = useState<string | null>(() => route.collectionId || null);

  useEffect(() => {
    if (route.collectionId !== undefined) {
      setSelectedCollectionId(route.collectionId || null);
    }
  }, [route.collectionId]);

  // Load initial deep link metadata if opened with /film/:id or /series/:id
  useEffect(() => {
    if (!route.id) return;
    if (route.section === 'movies') {
      apiFetch<Title>(`/api/movies/${route.id}`)
        .then((m) => setSelectedTitle(m))
        .catch(() => {});
    } else if (route.section === 'shows') {
      apiFetch<Title>(`/api/tv/${route.id}`)
        .then((s) => setSelectedShow(s))
        .catch(() => {});
    }
  }, []);

  // Synchronize actual watch time from server preferences on startup / login
  useEffect(() => {
    if (!user || !serverReady) return;
    serverFetch('/api/user/preferences')
      .then((res) => res.json())
      .then((data) => {
        if (data?.preferences?.actual_watch_seconds !== undefined) {
          const remoteSec = Number(data.preferences.actual_watch_seconds);
          const localSec = Number(getScopedItem('actual_watch_seconds') || 0);
          if (remoteSec > localSec) {
            setScopedItem('actual_watch_seconds', String(remoteSec));
            window.dispatchEvent(new CustomEvent('actual-watch-time-updated', { detail: remoteSec }));
          }
        }
      })
      .catch(() => {});
  }, [user, serverReady]);

  const { data: trendingMovies } = useTrending('movie');

  const handleNavigate = useCallback((s: NavSection, collectionId?: string) => {
    setSelectedTitle(null);
    setSelectedEpisode(null);
    if (s !== 'shows') {
      setSelectedShow(null);
      setActiveEpisodeId(null);
    }
    if (s === 'collections') {
      setSelectedCollectionId(collectionId || null);
    } else {
      setSelectedCollectionId(null);
    }
    setSection(s);
    pushRoute(s, undefined, undefined, collectionId);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, [pushRoute]);

  // TV focus management
  const tvNavElements: FocusableElement[] = [
    { id: 'nav-home', row: 0, col: 0, onSelect: () => handleNavigate('home') },
    { id: 'nav-movies', row: 1, col: 0, onSelect: () => handleNavigate('movies') },
    { id: 'nav-shows', row: 2, col: 0, onSelect: () => handleNavigate('shows') },
    { id: 'nav-anime', row: 3, col: 0, onSelect: () => handleNavigate('anime') },
    { id: 'nav-iptv', row: 4, col: 0, onSelect: () => handleNavigate('iptv') },
    { id: 'nav-collections', row: 5, col: 0, onSelect: () => handleNavigate('collections') },
    { id: 'nav-search', row: 6, col: 0, onSelect: () => handleNavigate('search') },
    { id: 'nav-settings', row: 7, col: 0, onSelect: () => handleNavigate('settings') },
  ];

  useFocus({
    elements: tv ? tvNavElements : [],
    enabled: tv,
    initialFocus: 'nav-home',
    onBack: () => {
      if (section !== 'home') handleNavigate('home');
    },
  });

  // Start sync when user is authenticated
  useEffect(() => {
    if (user) {
      // Merge local data with server on login
      syncClient.mergeWithServer();
      // Start periodic sync (every 30 seconds)
      syncClient.start(30000);
    } else {
      syncClient.stop();
    }

    return () => {
      syncClient.stop();
    };
  }, [user]);

  const handleMoodChange = useCallback((m: Mood) => {
    setMood(m);
  }, []);

  const handleSelect = useCallback((title: Title) => {
    if (title.type === 'tv' || title.type === 'show') {
      let initSeason = 1;
      let initEpisodeId: string | null = null;
      try {
        const saved = localStorage.getItem(`last_season_${title.id}`);
        if (saved) initSeason = parseInt(saved, 10) || 1;
        const savedEp = localStorage.getItem(`last_episode_${title.id}`);
        if (savedEp) initEpisodeId = savedEp;
      } catch {}
      setSelectedShow(title);
      setSelectedSeason(initSeason);
      setActiveEpisodeId(initEpisodeId);
      setSelectedEpisode(null);
      setSelectedTitle(null);
      setSection('shows');
      pushRoute('shows', title.id, title.name);
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    setSelectedTitle(title);
    setSelectedEpisode(null);
    pushRoute(section === 'shows' ? 'shows' : 'movies', title.id, title.name);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, [pushRoute, section]);

  const handleCloseMovieDetails = useCallback(() => {
    setSelectedTitle(null);
    if (isWeb() && typeof window !== 'undefined' && window.history.state?.id) {
      window.history.back();
    } else {
      replaceRoute(section || 'movies');
    }
  }, [section, replaceRoute]);

  const handleSelectShow = useCallback((show: Title | null) => {
    setSelectedShow(show);
    if (show) {
      pushRoute('shows', show.id, show.name);
    } else {
      if (isWeb() && typeof window !== 'undefined' && window.history.state?.id) {
        window.history.back();
      } else {
        replaceRoute('shows');
      }
    }
  }, [pushRoute, replaceRoute]);

  const lastSavedTime = useRef(0);
  const lastKnownTimeRef = useRef(0);
  const watchTrackerRef = useRef<{
    lastVideoTime: number;
    lastClock: number;
    accumulatedSeconds: number;
    lastServerSyncTime: number;
  }>({
    lastVideoTime: -1,
    lastClock: 0,
    accumulatedSeconds: 0,
    lastServerSyncTime: 0,
  });

  const handlePlay = useCallback((title: Title, externalSubs?: any[]) => {
    if (!title.videoUrl) {
      handleSelect(title);
      return;
    }
    setPlaying(title);
    setPlayingExternalSubs(externalSubs || []);
    lastSavedTime.current = 0;
    watchTrackerRef.current = {
      lastVideoTime: -1,
      lastClock: 0,
      accumulatedSeconds: 0,
      lastServerSyncTime: Date.now(),
    };

    // Report activity to server
    serverFetch('/api/user/activity', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'watching',
        titleId: title.id,
        titleName: title.name,
      }),
    }).catch(() => {});
  }, [handleSelect]);

  const handleTimeUpdate = useCallback((time: number) => {
    const now = Date.now();
    const tracker = watchTrackerRef.current;

    // Track actual continuous playback time (ignoring seek jumps & pause intervals)
    if (tracker.lastVideoTime >= 0 && tracker.lastClock > 0) {
      const videoDelta = time - tracker.lastVideoTime;
      const clockDelta = (now - tracker.lastClock) / 1000;

      // Realistic playback:
      // Browser timeupdate fires every ~200-250ms (videoDelta ~ 0.20-0.25s).
      // Accept delta between 0.05s and 4.0s, ensuring video progress matches real clock within 2.0s.
      if (
        videoDelta > 0.05 &&
        videoDelta <= 4.0 &&
        clockDelta > 0.05 &&
        clockDelta <= 4.0 &&
        Math.abs(videoDelta - clockDelta) < 2.0
      ) {
        tracker.accumulatedSeconds += videoDelta;
        if (tracker.accumulatedSeconds >= 1.0) {
          const wholeSec = Math.floor(tracker.accumulatedSeconds);
          tracker.accumulatedSeconds -= wholeSec;

          try {
            const prev = Number(getScopedItem('actual_watch_seconds') || 0);
            const next = prev + wholeSec;
            setScopedItem('actual_watch_seconds', String(next));
            window.dispatchEvent(new CustomEvent('actual-watch-time-updated', { detail: next }));

            // Periodically sync to server every 60 seconds of playback
            if (now - tracker.lastServerSyncTime >= 60000) {
              tracker.lastServerSyncTime = now;
              serverFetch('/api/user/preferences', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ preferences: { actual_watch_seconds: next } }),
              }).catch(() => {});
            }
          } catch {}
        }
      }
    }
    tracker.lastVideoTime = time;
    tracker.lastClock = now;
    if (playing && time >= 0) {
      lastKnownTimeRef.current = time;
    }

    // Save position every 5 seconds
    if (playing && Math.abs(time - lastSavedTime.current) > 5) {
      savePlaybackPosition(playing.id, time, playing);
      lastSavedTime.current = time;

      // Sync to server
      syncClient.saveWatchProgress({
        tmdbId: playing.id,
        mediaType: playing.type || 'movie',
        titleName: playing.name,
        poster: playing.poster,
        progress: Math.floor(time),
        timestamp: Date.now(),
      });
    }
  }, [playing]);

  const handlePlayerExit = useCallback(() => {
    if (playing) {
      const finalTime = lastKnownTimeRef.current > 0 ? lastKnownTimeRef.current : lastSavedTime.current;
      savePlaybackPosition(playing.id, finalTime, playing);
    }

    const tracker = watchTrackerRef.current;
    if (tracker.accumulatedSeconds >= 0.5) {
      try {
        const prev = Number(getScopedItem('actual_watch_seconds') || 0);
        const next = prev + 1;
        setScopedItem('actual_watch_seconds', String(next));
        window.dispatchEvent(new CustomEvent('actual-watch-time-updated', { detail: next }));
      } catch {}
    }
    tracker.lastVideoTime = -1;
    tracker.lastClock = 0;
    tracker.accumulatedSeconds = 0;

    // Sync actual watch time to server preferences
    try {
      const totalSec = Number(getScopedItem('actual_watch_seconds') || 0);
      if (totalSec > 0) {
        serverFetch('/api/user/preferences', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ preferences: { actual_watch_seconds: totalSec } }),
        }).catch(() => {});
      }
    } catch {}

    const isShow = playing?.type === 'tv' || playing?.type === 'anime' || Boolean((playing as any)?.episode);
    setPlaying(null);
    // Return directly to the series view with the current season & active episode highlighted
    if (selectedEpisode) {
      setSelectedEpisode(null);
      setSection('shows');
    } else if (isShow) {
      setSection('shows');
    }
  }, [playing, selectedEpisode]);

  const handleEpisodeSelect = useCallback((ep: Episode) => {
    setSelectedEpisode(ep);
    setSelectedSeason(ep.season);
    setActiveEpisodeId(ep.id);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, []);


  // Handle Android back button / swipe-back gesture
  useEffect(() => {
    const p = window.location.protocol;
    const isNative = p === 'capacitor:' || p === 'file:' || (p === 'https:' && window.location.hostname === 'localhost');
    if (!isNative) return;

    let removeListener: (() => void) | null = null;

    import('@capacitor/app').then(({ App: CapApp }) => {
      CapApp.addListener('backButton', ({ canGoBack }) => {
        if (playing) {
          const evt = new CustomEvent('player-back', { cancelable: true });
          const handled = !window.dispatchEvent(evt);
          if (!handled) {
            handlePlayerExit();
          }
          return;
        }

        // Check if any modal / dialog / overlay is open in the DOM
        const openModals = Array.from(document.querySelectorAll<HTMLElement>('[data-modal="true"], [role="dialog"], [aria-modal="true"]'));
        if (openModals.length > 0) {
          // Dispatch synthetic Escape / Back keydown event so the topmost modal's key listener closes it
          const backEvt = new KeyboardEvent('keydown', {
            key: 'Escape',
            code: 'Escape',
            keyCode: 27,
            which: 27,
            bubbles: true,
            cancelable: true
          });
          const handled = !window.dispatchEvent(backEvt);
          if (handled) {
            return;
          }

          // If event wasn't prevented, find close button of the topmost modal and click it
          const topModal = openModals[openModals.length - 1];
          const closeBtn = topModal.querySelector<HTMLElement>(
            'button[aria-label="Закрыть"], button[aria-label="Close"], button[aria-label="Назад"], button.close-modal-btn'
          );
          if (closeBtn) {
            closeBtn.click();
            return;
          }
          return;
        }

        if (selectedEpisode) {
          setSelectedEpisode(null);
          setSection('shows');
        } else if (selectedShow) {
          setSelectedShow(null);
        } else if (selectedTitle) {
          setSelectedTitle(null);
        } else if (section === 'settings') {
          const evt = new Event('settings-back', { cancelable: true });
          const handled = !document.dispatchEvent(evt);
          if (!handled) {
            setSection('home');
          }
        } else if (section === 'collections' && selectedCollectionId) {
          setSelectedCollectionId(null);
          pushRoute('collections');
        } else if (section !== 'home') {
          setSection('home');
        } else if (canGoBack) {
          CapApp.exitApp();
        }
      }).then(l => { removeListener = () => l.remove(); });
    });

    return () => { removeListener?.(); };
  }, [playing, selectedEpisode, selectedShow, selectedTitle, section, handlePlayerExit]);

  if (!serverReady) {
    return <ServerSetup onConnected={() => confirmServer()} initialError={connectionError} />;
  }

  if (loading) {
    return (
      <div className="min-h-screen w-full flex items-center justify-center">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-white/20 border-t-white/80" />
      </div>
    );
  }

  if (needsSetup) {
    return (
      <>
        <AmbientBackground mood="warm" />
        <SetupView />
      </>
    );
  }

  if (!user) {
    return (
      <>
        <AmbientBackground mood="warm" />
        <LoginView />
      </>
    );
  }

  return (
    <div className={`relative min-h-screen w-full ${tv ? 'pl-[220px]' : ''}`}>
      <AmbientBackground mood={mood} />

      {tv ? (
        <TvNav active={section} focusedId={tvNavFocused} onNavigate={handleNavigate} />
      ) : (
        (!isTvDevice || (!selectedTitle && !selectedEpisode && !playing)) && (
          <TopNav active={section} onNavigate={handleNavigate} />
        )
      )}

      <main className={isTvDevice ? '' : 'pb-20 xl:pb-0'}>
        {playing ? (
          (tv || isTvDevice) ? (
            <TvPlayer
              title={playing}
              onExit={handlePlayerExit}
              initialTime={getPlaybackPosition(playing.id)}
              onTimeUpdate={handleTimeUpdate}
              externalSubs={playingExternalSubs}
            />
          ) : (
            <Player
              title={playing}
              onExit={handlePlayerExit}
              initialTime={getPlaybackPosition(playing.id)}
              onTimeUpdate={handleTimeUpdate}
              externalSubs={playingExternalSubs}
            />
          )
        ) : selectedEpisode ? (
          <EpisodeDetails
            episode={selectedEpisode}
            series={selectedShow || undefined}
            onBack={() => {
              setSelectedEpisode(null);
              setSection('shows');
              if (selectedShow) {
                replaceRoute('shows', selectedShow.id, selectedShow.name);
              } else {
                replaceRoute('shows');
              }
            }}
            onPlay={handlePlay}
            onSelectEpisode={handleEpisodeSelect}
          />
        ) : selectedTitle ? (
          <MovieDetails
            title={selectedTitle}
            onBack={handleCloseMovieDetails}
            onPlay={handlePlay}
            onSelect={handleSelect}
          />
        ) : section === 'home' ? (
          tv ? (
            <TvHome onSelect={handleSelect} onPlay={handlePlay} />
          ) : (
            <Home
              heroTitles={trendingMovies}
              onSelect={handleSelect}
              onPlay={handlePlay}
              onSelectCollection={(colId) => handleNavigate('collections', colId)}
              onMoodChange={handleMoodChange}
              mood={mood}
            />
          )
        ) : section === 'search' ? (
          <SearchView onSelect={handleSelect} initialQuery={route.searchQuery} />
        ) : (section === 'live' || section === 'iptv') ? (
          <IPTVView onPlay={handlePlay} />
        ) : section === 'settings' ? (
          <SettingsView onClose={() => handleNavigate('home')} />
        ) : section === 'collections' ? (
          <CollectionsView
            onSelect={handleSelect}
            initialCollectionId={selectedCollectionId}
            onCollectionChange={(colId) => {
              setSelectedCollectionId(colId);
              if (colId) {
                pushRoute('collections', undefined, undefined, colId);
              } else {
                pushRoute('collections');
              }
            }}
          />
        ) : section === 'my' ? (
          <MyView onSelect={handleSelect} />
        ) : section === 'movies' ? (
          <MoviesLibrary onSelect={handleSelect} />
        ) : section === 'shows' ? (
          <TVShows
            onSelect={handleSelect}
            onPlay={handlePlay}
            onEpisodeSelect={handleEpisodeSelect}
            selectedShow={selectedShow}
            onSelectShow={handleSelectShow}
            season={selectedSeason}
            onSelectSeason={setSelectedSeason}
            activeEpisodeId={activeEpisodeId}
          />
        ) : section === 'anime' ? (
          <AnimeView onSelect={handleSelect} onPlay={handlePlay} />
        ) : section === 'profile' ? (
          <ProfileView onSelect={handleSelect} />
        ) : section === 'downloads' ? (
          <DownloadManager onPlay={handlePlay} />
        ) : section === 'notifications' ? (
          <NotificationsView onSelect={handleSelect} titles={trendingMovies} />
        ) : (
          <Home
            heroTitles={trendingMovies}
            onSelect={handleSelect}
            onPlay={handlePlay}
            onMoodChange={handleMoodChange}
            mood={mood}
          />
        )}
      </main>
    </div>
  );
}
