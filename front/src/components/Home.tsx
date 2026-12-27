import { useState, useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { Title } from '@/api/client';
import { useTrending } from '@/hooks/useTrending';
import { usePopular } from '@/hooks/usePopular';
import { serverUrl, serverFetch } from '@/api/server';
import Hero, { moodGrade } from './Hero';
import ContentRow from './ContentRow';
import ShowcaseRow from './ShowcaseRow';
import CollectionBanner from './CollectionBanner';
import Top10Row from './Top10Row';
import NetflixRow from './NetflixRow';
import { useTopRated, useNowPlaying, useGenreCatalog } from '@/hooks/useCatalog';
import { getHomeShelves, syncHomeShelvesFromServer, type HomeShelfConfig } from '@/utils/homeShelves';
import { syncClient, getScopedItem, setScopedItem } from '@/api/sync';
import { isTV } from '@/hooks/usePlatform';

// Get playback positions from user-scoped storage with timestamps and title info
function getPlaybackPositions(): Record<number, { time: number; timestamp: number; title?: Title }> {
  try {
    const rawStr = getScopedItem('playback_positions');
    const raw = JSON.parse(rawStr || '{}');
    const result: Record<number, { time: number; timestamp: number; title?: Title }> = {};
    for (const [id, value] of Object.entries(raw)) {
      const numId = Number(id);
      if (isNaN(numId) || numId <= 0 || id.includes('_')) continue;
      if (typeof value === 'object' && value !== null) {
        result[numId] = value as { time: number; timestamp: number; title?: Title };
      } else {
        result[numId] = { time: value as number, timestamp: 0 };
      }
    }
    return result;
  } catch {
    return {};
  }
}

const ROTATION_MS = 11000;

type Mood = 'warm' | 'cool' | 'neutral' | 'tension' | 'playful' | 'organic';

interface HomeProps {
  heroTitles: Title[];
  onSelect: (title: Title) => void;
  onPlay: (title: Title) => void;
  onSelectCollection?: (collectionId: string) => void;
  onMoodChange: (mood: Mood, image: string) => void;
  mood: Mood;
}

export default function Home({ heroTitles, onSelect, onPlay, onSelectCollection, onMoodChange, mood }: HomeProps) {
  const { t } = useTranslation();
  const [active, setActive] = useState(0);
  const [imgLoaded, setImgLoaded] = useState(false);
  const [shelves, setShelves] = useState<HomeShelfConfig[]>(getHomeShelves);
  const [positionsVersion, setPositionsVersion] = useState(0);

  useEffect(() => {
    syncHomeShelvesFromServer();
    const onShelvesChanged = () => {
      setShelves(getHomeShelves());
    };
    window.addEventListener('home-shelves-changed', onShelvesChanged);

    const onPositionsSynced = () => {
      setPositionsVersion((v) => v + 1);
    };
    window.addEventListener('playback-positions-synced', onPositionsSynced);
    window.addEventListener('storage', onPositionsSynced);

    // Initial pull & merge on Home mount to ensure full sync with TV and DB
    syncClient.mergeWithServer().then(() => {
      setPositionsVersion((v) => v + 1);
    }).catch(() => {});

    return () => {
      window.removeEventListener('home-shelves-changed', onShelvesChanged);
      window.removeEventListener('playback-positions-synced', onPositionsSynced);
      window.removeEventListener('storage', onPositionsSynced);
    };
  }, []);

  const { data: trendingMovies } = useTrending('movie');
  const { data: popularMovies } = usePopular('movie', 1);
  const { data: popularMovies2 } = usePopular('movie', 2);
  const { data: popularTv } = usePopular('tv', 1);
  const { data: trendingTv } = useTrending('tv');
  const { data: nowPlayingMovies } = useNowPlaying(1);
  const { data: topRatedMovies } = useTopRated('movie', 1);
  const { data: actionMovies } = useGenreCatalog('movie', 28, 1);
  const { data: comedyMovies } = useGenreCatalog('movie', 35, 1);
  const { data: scifiMovies } = useGenreCatalog('movie', 878, 1);
  const { data: familyMovies } = useGenreCatalog('movie', 16, 1);

  const availableHeroTitles = heroTitles.length > 0 ? heroTitles : popularMovies.length > 0 ? popularMovies : trendingTv;
  const current = availableHeroTitles[active] || availableHeroTitles[0] || null;

  useEffect(() => {
    if (isTV() || availableHeroTitles.length === 0) return;
    const timer = setInterval(() => {
      const activeEl = document.activeElement;
      const isInput = activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA');
      if (isInput) return;
      if (window.scrollY > 600) return;
      setActive((prev) => (prev + 1) % availableHeroTitles.length);
    }, 8000);
    return () => clearInterval(timer);
  }, [availableHeroTitles.length]);

  useEffect(() => {
    if (isTV()) return;
    if (current) {
      onMoodChange('warm', serverUrl(current.backdrop));
    }
  }, [active, current, onMoodChange]);

  useEffect(() => {
    setImgLoaded(false);
    if (!current) {
      return;
    }

    const url = serverUrl(current.backdrop);

    // Show Hero after 1s even if image hasn't loaded (fallback)
    const fallback = setTimeout(() => {
      setImgLoaded(true);
    }, 1000);

    const img = new Image();
    img.src = url;
    img.onload = () => {
      clearTimeout(fallback);
      setImgLoaded(true);
    };
    img.onerror = () => {
      clearTimeout(fallback);
      setImgLoaded(true);
    };

    return () => clearTimeout(fallback);
  }, [current]);

  // Get continue watching from playback positions, sorted strictly by most recent
  // Get continue watching from playback positions, sorted strictly by most recent
  const continueWatching = useMemo(() => {
    const positions = getPlaybackPositions();
    const entries = Object.entries(positions);
    if (entries.length === 0) return [];

    // Sort strictly by timestamp (most recent first)
    const sortedEntries = entries
      .filter(([id]) => !isNaN(Number(id)) && Number(id) > 0 && !id.includes('_'))
      .sort(([, a], [, b]) => {
        return (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0);
      });

    // Find titles that have been watched across all catalog shelves
    const allTitles = [
      ...trendingMovies,
      ...popularMovies,
      ...popularMovies2,
      ...popularTv,
      ...trendingTv,
      ...nowPlayingMovies,
      ...topRatedMovies,
      ...actionMovies,
      ...comedyMovies,
      ...scifiMovies,
      ...familyMovies,
    ];
    const watched: Title[] = [];
    const seenIds = new Set<number>();

    for (const [id, entry] of sortedEntries) {
      const numId = Number(id);
      if (seenIds.has(numId)) continue;
      seenIds.add(numId);

      // First try to find in catalog
      const found = allTitles.find(t => t.id === numId || (t as any).tmdbId === numId);
      if (found) {
        watched.push(found);
      } else if (entry.title && (entry.title.name || (entry.title as any).title)) {
        // Use saved title info with defaults for missing fields
        const saved = entry.title as any;
        const rawName = saved.name || saved.title || 'Медиа';
        const cleanSavedName = rawName
          ? rawName.replace(/\s*—\s*Сезон.*$/i, '').replace(/\s*—\s*S\d+.*$/i, '').replace(/\s*·\s*S\d+.*$/i, '').trim()
          : 'Медиа';
        const bestPoster = saved.poster || saved.backdrop || '';
        const bestBackdrop = saved.backdrop || saved.poster || '';
        watched.push({
          id: saved.id || numId,
          tmdbId: saved.tmdbId || saved.id || numId,
          name: cleanSavedName,
          type: saved.type || 'movie',
          year: saved.year || 0,
          runtime: saved.runtime || '',
          rating: saved.rating || '',
          score: saved.score || 0,
          genres: saved.genres || [],
          description: saved.description || '',
          backdrop: bestBackdrop,
          poster: bestPoster,
          logoText: cleanSavedName,
        } as Title);
      } else {
        // Construct fallback item so enrichment can immediately fetch full details
        const mediaType = (entry.title && entry.title.type) || 'movie';
        watched.push({
          id: numId,
          tmdbId: numId,
          name: 'Медиа',
          type: mediaType,
          year: 0,
          runtime: '',
          rating: '',
          score: 0,
          genres: [],
          description: '',
          backdrop: '',
          poster: '',
          logoText: 'Медиа',
        } as Title);
      }
      if (watched.length >= 20) break;
    }

    return watched;
  }, [
    trendingMovies,
    popularMovies,
    popularMovies2,
    popularTv,
    trendingTv,
    nowPlayingMovies,
    topRatedMovies,
    actionMovies,
    comedyMovies,
    scifiMovies,
    familyMovies,
    positionsVersion
  ]);

  const attemptedEnrichIdsRef = useRef<Set<number>>(new Set());

  // Enrich continueWatching items that lack backdrops, year, or proper title
  useEffect(() => {
    if (continueWatching.length === 0) return;
    const needEnrich = continueWatching.filter(
      (t) =>
        !attemptedEnrichIdsRef.current.has(Number(t.id)) &&
        (!t.backdrop || !t.year || t.year <= 1900 || t.name === 'Медиа' || !t.name)
    );
    if (needEnrich.length === 0) return;
    needEnrich.slice(0, 8).forEach((t) => attemptedEnrichIdsRef.current.add(Number(t.id)));

    let active = true;
    (async () => {
      let updatedAny = false;
      const positions = JSON.parse(getScopedItem('playback_positions') || '{}');

      for (const item of needEnrich.slice(0, 8)) {
        if (!active) break;
        try {
          let details: any = null;
          let effectiveType = item.type || 'movie';
          const primaryUrl = effectiveType === 'tv' ? `/api/tv/${item.id}` : `/api/movies/${item.id}`;
          let res = await serverFetch(primaryUrl);
          if (res.ok) {
            details = await res.json();
          } else {
            // Try opposite type in case it was misclassified
            const altUrl = effectiveType === 'tv' ? `/api/movies/${item.id}` : `/api/tv/${item.id}`;
            const altRes = await serverFetch(altUrl);
            if (altRes.ok) {
              details = await altRes.json();
              effectiveType = effectiveType === 'tv' ? 'movie' : 'tv';
            }
          }

          if (details && (details.backdrop || details.poster || details.name || details.title || details.year)) {
            const entry = positions[item.id] || { time: 0, timestamp: Date.now() };
            const existingTitle = (typeof entry === 'object' && entry.title) || {};
            const cleanName = (details.name || details.title || existingTitle.name || item.name || '')
              .replace(/\s*—\s*Сезон.*$/i, '')
              .replace(/\s*—\s*S\d+.*$/i, '')
              .replace(/\s*·\s*S\d+.*$/i, '')
              .trim();

            positions[item.id] = {
              ...entry,
              title: {
                ...existingTitle,
                id: item.id,
                name: cleanName || item.name,
                poster: details.poster || details.poster_path || existingTitle.poster || item.poster,
                backdrop: details.backdrop || details.backdrop_path || existingTitle.backdrop || item.backdrop,
                year: details.year || existingTitle.year || item.year,
                runtime: details.runtime || existingTitle.runtime || item.runtime,
                score: details.score || details.vote_average || existingTitle.score || item.score,
                genres: details.genres || existingTitle.genres || item.genres,
                type: effectiveType,
              },
            };
            updatedAny = true;
          }
        } catch {}
      }

      if (active && updatedAny) {
        setScopedItem('playback_positions', JSON.stringify(positions));
        setPositionsVersion((v) => v + 1);
      }
    })();

    return () => {
      active = false;
    };
  }, [continueWatching]);

  const becauseYouWatched = trendingMovies;
  const tonightForYou = popularMovies;
  const newThisWeek = trendingTv;
  const topRated = useMemo(() => {
    const combined = [...popularMovies, ...popularMovies2];
    const unique = Array.from(new Map(combined.map(m => [m.id, m])).values());
    return unique.sort((a, b) => b.score - a.score).slice(0, 20);
  }, [popularMovies, popularMovies2]);

  const grade = current ? moodGrade['warm'] : null;

  const renderShelf = (shelfId: string) => {
    switch (shelfId) {
      case 'continueWatching':
        return continueWatching.length > 0 ? (
          <ContentRow
            key="continueWatching"
            label={t('home.continueWatching')}
            subtitle={t('home.continueWatchingDesc')}
            titles={continueWatching}
            variant="landscape"
            onSelect={onSelect}
          />
        ) : null;
      case 'top10Movies':
        return (
          <Top10Row
            key="top10Movies"
            label="Топ-10 фильмов сегодня"
            subtitle="Самые просматриваемые кинокартины прямо сейчас"
            titles={popularMovies.length > 0 ? popularMovies : trendingMovies}
            onSelect={onSelect}
            onPlay={onPlay}
          />
        );
      case 'netflixMovies':
        return (
          <NetflixRow
            key="netflixMovies"
            type="movie"
            onSelect={onSelect}
          />
        );
      case 'nowPlaying':
        return nowPlayingMovies.length > 0 ? (
          <ContentRow
            key="nowPlaying"
            label="Новинки в кино и цифровые релизы"
            subtitle="Свежие премьеры в наилучшем качестве"
            titles={nowPlayingMovies}
            variant="landscape"
            personality="trending"
            onSelect={onSelect}
          />
        ) : null;
      case 'top10Tv':
        return (
          <Top10Row
            key="top10Tv"
            label="Топ-10 сериалов недели"
            subtitle="Главные многосерийные хиты и продолжения историй"
            titles={popularTv.length > 0 ? popularTv : trendingTv}
            onSelect={onSelect}
            onPlay={onPlay}
          />
        );
      case 'netflixTv':
        return (
          <NetflixRow
            key="netflixTv"
            type="tv"
            onSelect={onSelect}
          />
        );
      case 'topRated':
        return (
          <ShowcaseRow
            key="topRated"
            label="Шедевры мирового кино"
            subtitle="Фильмы с высочайшими оценками критиков и зрителей"
            titles={topRatedMovies.length > 0 ? topRatedMovies : topRated}
            onSelect={onSelect}
            glow
          />
        );
      case 'action':
        return actionMovies.length > 0 ? (
          <ContentRow
            key="action"
            label="Боевики и приключения"
            subtitle="Динамичные блокбастеры, захватывающие сюжеты и экшн"
            titles={actionMovies}
            variant="portrait"
            personality="editorial"
            onSelect={onSelect}
          />
        ) : null;
      case 'banner':
        return <CollectionBanner key="banner" onSelect={onSelect} onPlay={onPlay} onSelectCollection={onSelectCollection} />;
      case 'comedy':
        return comedyMovies.length > 0 ? (
          <ContentRow
            key="comedy"
            label="Комедии для отличного настроения"
            subtitle="Легкие и остроумные истории для приятного вечера"
            titles={comedyMovies}
            variant="portrait"
            onSelect={onSelect}
          />
        ) : null;
      case 'scifi':
        return scifiMovies.length > 0 ? (
          <ContentRow
            key="scifi"
            label="Фантастика и другие миры"
            subtitle="Космос, киберпанк, магия и альтернативные вселенные"
            titles={scifiMovies}
            variant="landscape"
            personality="trending"
            onSelect={onSelect}
          />
        ) : null;
      case 'family':
        return familyMovies.length > 0 ? (
          <ContentRow
            key="family"
            label="Семейный вечер и анимация"
            subtitle="Красочные шедевры мультипликации и доброе кино"
            titles={familyMovies}
            variant="portrait"
            personality="awards"
            onSelect={onSelect}
          />
        ) : null;
      default:
        return null;
    }
  };

  return (
    <div className="relative">
      <div className="pointer-events-none absolute inset-x-0 top-0 z-0 overflow-hidden" style={{ height: '150vh' }}>
        {!isTV() && current && (
          <>
            <div
              className="absolute inset-0"
              style={{
                backgroundImage: `url(${serverUrl(current.backdrop)})`,
                backgroundSize: 'cover',
                backgroundPosition: '72% center',
                filter: 'blur(70px) saturate(1.4) brightness(0.72)',
                opacity: imgLoaded ? 0.5 : 0,
                transition: 'opacity 2000ms ease-out',
                maskImage:
                  'linear-gradient(to bottom, transparent 0%, transparent 42vh, #000 56vh, #000 68vh, rgba(0,0,0,0.45) 82vh, transparent 110vh)',
                WebkitMaskImage:
                  'linear-gradient(to bottom, transparent 0%, transparent 42vh, #000 56vh, #000 68vh, rgba(0,0,0,0.45) 82vh, transparent 110vh)',
                transform: 'scale(1.2)',
              }}
            />
            {grade && (
              <div
                className="absolute inset-0"
                style={{
                  background: grade.grade,
                  mixBlendMode: 'soft-light',
                  opacity: imgLoaded ? 0.4 : 0,
                  transition: 'opacity 2000ms ease-out',
                  maskImage:
                    'linear-gradient(to bottom, transparent 42vh, #000 56vh, rgba(0,0,0,0.4) 75vh, transparent 95vh)',
                  WebkitMaskImage:
                    'linear-gradient(to bottom, transparent 42vh, #000 56vh, rgba(0,0,0,0.4) 75vh, transparent 95vh)',
                }}
              />
            )}
          </>
        )}
      </div>

      {/* On TV: Hero block removed per request; shelves start directly from the top */}
      {!isTV() && (
        current ? (
          <Hero
            current={current}
            titles={availableHeroTitles}
            active={active}
            setActive={setActive}
            onSelect={onSelect}
            onPlay={onPlay}
            imgLoaded={imgLoaded}
          />
        ) : (
          <div className="relative z-10 min-h-[520px] sm:min-h-[560px] lg:h-[76vh] lg:max-h-[780px] w-full overflow-hidden animate-pulse">
            <div className="absolute inset-0 bg-gradient-to-t from-[#08080a] via-white/[0.02] to-transparent" />
            <div className="relative min-h-[520px] sm:min-h-[560px] lg:h-[76vh] lg:max-h-[780px] flex items-end pt-24 sm:pt-28">
              <div className="w-full max-w-[1600px] px-6 pb-8 sm:pb-12 lg:pb-14 sm:px-8 lg:px-16 space-y-4">
                <div className="h-4 w-32 rounded-full bg-white/10" />
                <div className="h-10 w-96 max-w-full rounded-2xl bg-white/15" />
                <div className="h-4 w-48 rounded-full bg-white/10" />
                <div className="h-16 w-full max-w-lg rounded-2xl bg-white/10" />
                <div className="flex gap-4 pt-2">
                  <div className="h-12 w-36 rounded-full bg-white/20" />
                  <div className="h-12 w-32 rounded-full bg-white/10" />
                </div>
              </div>
            </div>
          </div>
        )
      )}

      <div className={`relative z-20 pb-10 ${isTV() ? 'pt-20' : 'pt-2 sm:pt-4'}`}>
        {shelves.filter((s) => s.enabled).map((s) => renderShelf(s.id))}

        <footer className="px-8 py-16 lg:px-14">
          <div className="flex items-center justify-between border-t border-white/[0.035] pt-10">
            <div className="flex items-center gap-2.5">
              <div className="relative flex h-5 w-5 items-center justify-center">
                <div className="absolute inset-0 rounded-full bg-gradient-to-br from-amber-200/60 to-amber-600/30 blur-[3px] opacity-50" />
                <div className="relative h-2 w-2 rounded-full bg-gradient-to-br from-amber-100 to-amber-500" />
              </div>
              <span className="text-display text-[16px] font-medium text-white/55">Lumière</span>
            </div>
            <p className="text-[12px] text-white/22">Медиацентр нового поколения</p>
          </div>
        </footer>
      </div>
    </div>
  );
}
