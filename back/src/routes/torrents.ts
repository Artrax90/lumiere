import type { FastifyInstance } from 'fastify';
import os from 'os';
import http from 'http';
import { join } from 'path';
import { existsSync, readdirSync, readFileSync, createReadStream, mkdirSync, rmSync, statSync, unlinkSync } from 'fs';
import { exec, execFile, execSync, spawn } from 'child_process';
import { promisify } from 'util';
import { config } from '../config.js';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

function safeTorrentIndex(raw?: string): number {
  const n = parseInt(String(raw ?? '0'), 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, maxSize = 500): void {
  if (map.size >= maxSize && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

let jacredUrl = config.jacred.url;
let _cachedTorrUrl = config.torrserver.url;
let _lastTorrCheck = 0;

export async function getActiveTorrServerUrl(): Promise<string> {
  const now = Date.now();
  if (_cachedTorrUrl && now - _lastTorrCheck < 15000) {
    return _cachedTorrUrl;
  }
  const candidates = [config.torrserver.url, 'http://localhost:8090', 'http://localhost:8590', 'http://127.0.0.1:8090', 'http://127.0.0.1:8590'];
  const unique = Array.from(new Set(candidates));
  for (const url of unique) {
    try {
      const res = await fetch(`${url}/echo`, { signal: AbortSignal.timeout(500) });
      if (res.ok) {
        _cachedTorrUrl = url;
        _lastTorrCheck = now;
        return url;
      }
    } catch {}
  }
  return config.torrserver.url;
}

export const FALLBACK_PUBLIC_TRACKERS = [
  'http://retracker.local/announce',
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.openbittorrent.com:80/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://explodie.org:6969/announce',
  'http://tracker.t-ru.org/ann',
  'http://bt2.t-ru.org/ann?magnet',
  'http://tr.kinozal.tv/announce',
];

const TORRSERVER_URL = config.torrserver.url;

function isFfmpegAvailable(): boolean {
  try {
    execSync('ffmpeg -version', { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

let _vaapiAvailable: boolean | null = null;
function isVaapiAvailable(): boolean {
  if (_vaapiAvailable !== null) return _vaapiAvailable;
  try {
    if (!existsSync('/dev/dri/renderD128')) {
      _vaapiAvailable = false;
      return false;
    }
    // Verify that the driver can actually encode a test frame with VA-API
    execSync('ffmpeg -f lavfi -i nullsrc=s=64x64:d=0.04 -vaapi_device /dev/dri/renderD128 -vf format=nv12,hwupload -c:v h264_vaapi -f null -', {
      stdio: ['ignore', 'ignore', 'ignore'],
      timeout: 3000,
    });
    _vaapiAvailable = true;
    console.log('[FFmpeg] Intel QuickSync (VA-API) hardware acceleration active and verified (/dev/dri/renderD128)');
    return true;
  } catch (err: any) {
    console.warn('[FFmpeg] Intel VA-API not usable, falling back to software transcode:', err.message);
    _vaapiAvailable = false;
    return false;
  }
}

function getHlsTmpBase(): string {
  if (process.env.HLS_TMP_DIR) return process.env.HLS_TMP_DIR;
  if (process.platform === 'win32') return join(os.tmpdir(), 'lumiere-hls');
  // Always use server SSD disk (/tmp/lumiere-hls) instead of RAM /dev/shm (limited to 64MB in Docker)
  return '/tmp/lumiere-hls';
}

function getHlsDir(sessionId: string): string {
  const base = getHlsTmpBase();
  if (!existsSync(base)) {
    try { mkdirSync(base, { recursive: true }); } catch {}
  }
  return join(base, `hls-${sessionId}`);
}

interface JacRedResult {
  Title: string;
  Tracker: string;
  CategoryDesc?: string;
  Size: number;
  Seeders: number;
  Peers: number;
  MagnetUri?: string;
  Link?: string;
  Details?: string;
  PublishDate: string;
  Guid: string;
  languages?: string[];
  ffprobe?: Array<any>;
  info?: {
    quality?: number;
    videotype?: string;
    voices?: string[];
    types?: string[];
    sizeName?: string;
    name?: string;
    originalname?: string;
    relased?: number;
  };
}

export interface AudioTrackItem {
  lang: string;
  title?: string;
}

export interface TorrentItem {
  id: string;
  title: string;
  tracker: string;
  category: string;
  size: number;
  sizeFormatted: string;
  seeders: number;
  peers: number;
  magnet: string;
  link: string;
  details: string;
  date: string;
  hash?: string;
  voices?: string[];
  resolution?: string;
  channels?: string;
  audioTracks?: AudioTrackItem[];
  subtitles?: string[];
  bitrate?: string;
}

export function extractTorrentVoices(str: string, initialVoices?: string[]): string[] {
  const dubs = new Set<string>();
  if (Array.isArray(initialVoices)) {
    for (const v of initialVoices) {
      if (v && typeof v === 'string' && v.trim()) dubs.add(v.trim());
    }
  }

  if (!str) return Array.from(dubs);

  // 1. Delimited D / Dub / MVO / DVO / AVO / LVO / VO
  if (/[\s|\[\/(]D[\s|\]\/),]/i.test(str) || /\|\s*D\s*\|/i.test(str) || /\|\s*D\s*$/i.test(str)) dubs.add('Дубляж');
  if (/[\s|\[\/(]ПД[\s|\]\/),]/i.test(str) || /\bPD\b/i.test(str)) dubs.add('Проф. дубляж');
  if (/[\s|\[\/(]MVO[\s|\]\/),]/i.test(str) || /\bМВО\b/i.test(str)) dubs.add('MVO');
  if (/[\s|\[\/(]ПМ[\s|\]\/),]/i.test(str) || /\bPM\b/i.test(str)) dubs.add('Проф. многоголосый');
  if (/[\s|\[\/(]DVO[\s|\]\/),]/i.test(str) || /\bДВО\b/i.test(str)) dubs.add('DVO');
  if (/[\s|\[\/(]AVO[\s|\]\/),]/i.test(str) || /\bАVO\b/i.test(str) || /\bАВО\b/i.test(str)) dubs.add('AVO');
  if (/[\s|\[\/(]LVO[\s|\]\/),]/i.test(str) || /\bЛВО\b/i.test(str)) dubs.add('LVO');
  if (/[\s|\[\/(]VO[\s|\]\/),]/i.test(str)) dubs.add('Закадровый');
  if (/[\s|\[\/(]AD[\s|\]\/),]/i.test(str)) dubs.add('Тифло');

  // 2. Explicit Russian words
  if (/\b(Дубляж|Дублированный)\b/i.test(str)) dubs.add('Дубляж');
  if (/\b(Многоголосый|Проф\.?\s*многоголосый)\b/i.test(str)) dubs.add('Многоголосый');
  if (/\b(Двуголосый|Двухголосый)\b/i.test(str)) dubs.add('Двуголосый');
  if (/\b(Одноголосый)\b/i.test(str)) dubs.add('Одноголосый');
  if (/\b(Авторский)\b/i.test(str)) dubs.add('Авторский');
  if (/\b(Субтитры)\b/i.test(str)) dubs.add('Субтитры');

  // 3. 'от ...' release groups
  const otMatch = str.match(/\bот\s+([a-zA-Z0-9_\u0400-\u04FF]+)/i);
  if (otMatch && otMatch[1]) {
    const name = otMatch[1];
    if (!/^(WEB|BDRip|HDTV|DVDRip|1080p|720p|4k|2160p|h264|hevc|rip)$/i.test(name)) {
      dubs.add(name);
    }
  }

  // 4. Pipe delimited studio/release: | Studio | or | Studio
  const pipeMatches = str.matchAll(/\|\s*([a-zA-Z0-9_\u0400-\u04FF\s]{2,25}?)(?=\s*\||\s*$|\s*\[)/g);
  for (const m of pipeMatches) {
    const val = m[1].trim();
    if (val && !/^(D|MVO|DVO|AVO|LVO|VO|SDR|HDR|HDR10\+?|DV|4K|1080P|720P|WEB-DL|WEBRip|BDRip|HEVC|H\.?264|AVC)$/i.test(val)) {
      dubs.add(val);
    }
  }

  // 5. Popular studios & authors
  const studios = [
    'LostFilm', 'HDRezka', 'Rezka', 'HD-Rezka', 'NewStudio', 'Кубик в кубе', 'Red Head Sound', 'RHS',
    'AlexFilm', 'Jaskier', 'LineFilm', 'Пифагор', 'Кравец', 'Kravec', 'Невафильм', 'Flarrow Films',
    'TVShows', 'RuDub', 'ColdFilm', 'Кураж-Бамбей', 'AniLibria', 'AniDUB', 'SHIZA Project', 'Гоблин',
    'Сербин', 'Пучков', 'Колобок', 'Синема УС', 'Cinema US', 'Кириллица', 'СВ-Дубль', 'Мосфильм',
    'SDI Media', 'Videofilm', 'VSI', 'Novamedia', 'BaibaKo', 'Gears Media', 'AlphaProject',
    'Good People', 'Octopus', 'SoftBox', 'Steponee', 'AniStar', 'AniMedia', 'IdeaFilm',
    'ViruseProject', 'Sunshine Studio', 'OMSKBIRD', 'HamsterStudio', 'Kerob', 'MovieDalen',
    'селезень', 'seleZen', 'ELEKTRI4KA', 'Scarabey', 'Dalemake', 'DoMiNo'
  ];
  for (const st of studios) {
    const reg = new RegExp(`(^|[^a-zA-Z0-9_\u0400-\u04FF])${st}([^a-zA-Z0-9_\u0400-\u04FF]|$)`, 'i');
    if (reg.test(str)) {
      dubs.add(st);
    }
  }

  return Array.from(dubs);
}

const DUB_TYPES = new Set(['Дубляж', 'Проф. дубляж', 'Дублированный']);
const MVO_TYPES = new Set(['MVO', 'Многоголосый', 'Проф. многоголосый', 'ПМ', 'PM']);
const DVO_TYPES = new Set(['DVO', 'Двуголосый', 'Двухголосый', 'ДВ']);
const AVO_TYPES = new Set(['AVO', 'Одноголосый', 'Авторский', 'LVO', 'Закадровый', 'VO']);
const TECH_TAGS = new Set(['Субтитры', 'Тифло', 'AD']);

const KNOWN_AUDIO_STUDIOS = new Set([
  'MovieDalen', 'Red Head Sound', 'RHS', 'LostFilm', 'HDRezka', 'Rezka', 'HD-Rezka',
  'NewStudio', 'Кубик в кубе', 'Пифагор', 'Flarrow Films', 'Кураж-Бамбей', 'TVShows',
  'Невафильм', 'Мосфильм', 'AlexFilm', 'Jaskier', 'LineFilm', 'ColdFilm', 'BaibaKo',
  'Кириллица', 'Кравец', 'Kravec', 'Sound-Group', 'Good People', 'Дублики', 'AniLibria',
  'AniDUB', 'SHIZA Project', 'AnimeVost', 'Studio Band', 'СВ-Дубль', 'Paramount Comedy',
  '2x2', 'RuDub', 'Гоблин', 'Сербин', 'Пучков', 'Колобок', 'Синема УС', 'Cinema US',
  'SDI Media', 'Videofilm', 'VSI', 'Novamedia', 'AlphaProject', 'Octopus', 'SoftBox',
  'Steponee', 'AniStar', 'AniMedia', 'IdeaFilm', 'ViruseProject', 'Sunshine Studio',
  'OMSKBIRD', 'HamsterStudio', 'Kerob', 'Dalemake', 'DoMiNo'
]);

const RIPPER_GROUPS = new Set([
  'селезень', 'seleZen', 'ELEKTRI4KA', 'Gears Media', 'Scarabey', 'MegaPeer',
  'BLUEBIRD', 'DVOika', 'General Film', 'HDclub'
]);

function isVoiceCategory(v: string): boolean {
  return DUB_TYPES.has(v) || MVO_TYPES.has(v) || DVO_TYPES.has(v) || AVO_TYPES.has(v) || TECH_TAGS.has(v);
}

function isAudioStudio(v: string): boolean {
  if (KNOWN_AUDIO_STUDIOS.has(v)) return true;
  return !isVoiceCategory(v) && !RIPPER_GROUPS.has(v);
}

export function normalizeStudio(name: string): string {
  if (!name) return name;
  const n = name.trim();
  if (/^HD[- ]?Rezka(\s*Studio)?$/i.test(n) || /^Rezka(\s*Studio)?$/i.test(n)) return 'HDRezka';
  if (/^(Red Head Sound|RHS|РХС)$/i.test(n)) return 'Red Head Sound';
  if (/^Flarrow(\s*Films)?$/i.test(n)) return 'Flarrow Films';
  if (/^(Кравец|Kravec)$/i.test(n)) return 'Кравец';
  if (/^Кубик\s*в\s*кубе$/i.test(n)) return 'Кубик в кубе';
  if (/^Movie\s*Dalen$/i.test(n)) return 'MovieDalen';
  if (/^New\s*Studio$/i.test(n)) return 'NewStudio';
  if (/^Lost\s*Film$/i.test(n)) return 'LostFilm';
  if (/^TV\s*Shows$/i.test(n)) return 'TVShows';
  if (/^(AniLibria|Анилибрия)$/i.test(n)) return 'AniLibria';
  if (/^(AniDUB|Анидаб)$/i.test(n)) return 'AniDUB';
  if (/^Кураж[- ]?Бамбей$/i.test(n)) return 'Кураж-Бамбей';
  return n;
}

function getRipType(str: string): string {
  const s = (str || '').toUpperCase();
  if (/\b(WEB-DL|WEBDL)\b/.test(s)) return 'WEB-DL';
  if (/\b(WEB-DLRIP|WEBRIP)\b/.test(s)) return 'WEBRip';
  if (/\b(BDRIP|BRRIP|BLURAY|REMUX)\b/.test(s)) return 'BDRip';
  if (/\b(DCP|DCPRIP)\b/.test(s)) return 'DCPRip';
  if (/\b(HDTV|HDTVRIP)\b/.test(s)) return 'HDTV';
  if (/\b(CAM|CAMRIP|TS|TELESYNC)\b/.test(s)) return 'CAM';
  return 'OTHER';
}

export function normalizeLang(codeOrName: string): string {
  if (!codeOrName) return '';
  const s = codeOrName.trim().toLowerCase();
  if (/^(rus|ru|russian|русский|рус)$/i.test(s)) return 'RUS';
  if (/^(eng|en|english|английский|англ)$/i.test(s)) return 'ENG';
  if (/^(ukr|uk|ukrainian|украинский|укр)$/i.test(s)) return 'UKR';
  if (/^(jpn|ja|japanese|японский)$/i.test(s)) return 'JPN';
  if (/^(kor|ko|korean|корейский)$/i.test(s)) return 'KOR';
  if (/^(fra|fr|french|французский)$/i.test(s)) return 'FRA';
  if (/^(ger|de|german|немецкий)$/i.test(s)) return 'GER';
  if (/^(ita|it|italian|итальянский)$/i.test(s)) return 'ITA';
  if (/^(spa|es|spanish|испанский)$/i.test(s)) return 'SPA';
  if (/^(chi|zho|zh|chinese|китайский)$/i.test(s)) return 'CHI';
  return s.length <= 4 ? s.toUpperCase() : s.slice(0, 3).toUpperCase();
}

export function extractTorrentMediaMetadata(r: JacRedResult, rawVoices: string[] = []): {
  resolution?: string;
  channels?: string;
  audioTracks?: AudioTrackItem[];
  subtitles?: string[];
  bitrate?: string;
} {
  let resolution: string | undefined;
  let channels: string | undefined;
  let bitrate: string | undefined;
  const audioTracks: AudioTrackItem[] = [];
  const subtitlesSet = new Set<string>();

  const titleUpper = (r.Title || '').toUpperCase();
  const streams = Array.isArray(r.ffprobe) ? r.ffprobe : [];

  // 1. Video stream analysis
  const videoStreams = streams.filter((s) => s && s.codec_type === 'video' && s.width > 200 && s.height > 200);
  if (videoStreams.length > 0) {
    const mainVideo = videoStreams.reduce(
      (prev, curr) => (curr.width * curr.height > prev.width * prev.height ? curr : prev),
      videoStreams[0]
    );
    resolution = `${mainVideo.width}x${mainVideo.height}`;

    if (mainVideo.bit_rate && parseInt(mainVideo.bit_rate, 10) > 0) {
      bitrate = `${(parseInt(mainVideo.bit_rate, 10) / 1000000).toFixed(2)} Мбит/с`;
    } else if (mainVideo.tags?.BPS && parseInt(mainVideo.tags.BPS, 10) > 0) {
      bitrate = `${(parseInt(mainVideo.tags.BPS, 10) / 1000000).toFixed(2)} Мбит/с`;
    }
  }

  // Fallback resolution from title
  if (!resolution) {
    const resExactMatch = r.Title.match(/\b(\d{3,4})\s*[xх×]\s*(\d{3,4})\b/i);
    if (resExactMatch) {
      resolution = `${resExactMatch[1]}x${resExactMatch[2]}`;
    } else if (/\b(4K|2160P)\b/i.test(titleUpper)) {
      resolution = '3840x2160';
    } else if (/\b1080P\b/i.test(titleUpper)) {
      resolution = '1920x1080';
    } else if (/\b720P\b/i.test(titleUpper)) {
      resolution = '1280x720';
    } else if (/\b(480P|576P)\b/i.test(titleUpper)) {
      resolution = '720x480';
    }
  }

  // Fallback bitrate calculation from duration & file size
  if (!bitrate && r.Size > 0) {
    let durSec = 0;
    for (const s of streams) {
      const durStr = s?.tags?.DURATION;
      if (durStr && typeof durStr === 'string') {
        const parts = durStr.split(':');
        if (parts.length === 3) {
          const h = parseFloat(parts[0]) || 0;
          const m = parseFloat(parts[1]) || 0;
          const sec = parseFloat(parts[2]) || 0;
          const total = h * 3600 + m * 60 + sec;
          if (total > durSec) durSec = total;
        }
      }
    }
    if (durSec > 60) {
      const mbps = (r.Size * 8) / (durSec * 1000000);
      if (mbps > 0.1 && mbps < 200) {
        bitrate = `${mbps.toFixed(2)} Мбит/с`;
      }
    }
  }

  // 2. Audio streams analysis
  const audioStreams = streams.filter((s) => s && s.codec_type === 'audio');
  let maxChannels = 0;
  const hasAtmos = /\b(ATMOS|DOLBY\s*ATMOS)\b/i.test(titleUpper);

  if (audioStreams.length > 0) {
    const seenAudio = new Set<string>();
    for (const s of audioStreams) {
      const ch = s.channels || (s.channel_layout?.includes('7.1') ? 8 : s.channel_layout?.includes('5.1') ? 6 : 2);
      if (ch > maxChannels) maxChannels = ch;

      const rawLang = s.tags?.language || s.tags?.LANGUAGE || 'rus';
      const lang = normalizeLang(rawLang);

      let titleTrack = s.tags?.title || s.tags?.TITLE || '';
      let trackStudio = '';
      if (titleTrack) {
        trackStudio = normalizeStudio(titleTrack);
      }

      if (lang === 'RUS') {
        if (!trackStudio || trackStudio === 'Russian' || trackStudio === 'RUS') {
          const knownStudio = rawVoices.find((v) => isAudioStudio(v));
          if (knownStudio) {
            trackStudio = knownStudio;
          } else {
            const voiceCat = rawVoices.find((v) => isVoiceCategory(v));
            if (voiceCat) trackStudio = voiceCat;
          }
        }
      }

      const audioKey = `${lang}_${trackStudio}`;
      if (!seenAudio.has(audioKey)) {
        seenAudio.add(audioKey);
        audioTracks.push({
          lang,
          title: trackStudio && trackStudio !== lang && trackStudio !== 'Russian' ? trackStudio : undefined,
        });
      }
    }
  } else {
    const langs = Array.isArray(r.languages) ? r.languages : [];
    const hasRu =
      langs.some((l) => normalizeLang(l) === 'RUS') ||
      /\b(ДБ|MVO|DVO|AVO|ДУБЛЯЖ|RUS)\b/i.test(titleUpper) ||
      rawVoices.length > 0;
    const hasEn = langs.some((l) => normalizeLang(l) === 'ENG') || /\b(ENG|ENGLISH|ORIGINAL)\b/i.test(titleUpper);

    if (hasRu) {
      const knownStudio = rawVoices.find((v) => isAudioStudio(v));
      const voiceCat = rawVoices.find((v) => isVoiceCategory(v));
      audioTracks.push({
        lang: 'RUS',
        title: knownStudio || voiceCat,
      });
    }
    if (hasEn) {
      audioTracks.push({ lang: 'ENG' });
    }
  }

  if (hasAtmos) {
    channels = maxChannels >= 8 ? '7.1 Atmos' : maxChannels >= 6 ? '5.1 Atmos' : 'Atmos';
  } else if (maxChannels >= 8) {
    channels = '7.1';
  } else if (maxChannels >= 6) {
    channels = '5.1';
  } else if (maxChannels === 2) {
    channels = '2.0';
  } else if (/\b(7\.1)\b/.test(titleUpper)) {
    channels = '7.1';
  } else if (/\b(5\.1|DD5\.?1|AC3\s*5\.1)\b/.test(titleUpper)) {
    channels = '5.1';
  } else if (/\b(2\.0|STEREO)\b/.test(titleUpper)) {
    channels = '2.0';
  }

  // 3. Subtitles analysis
  const subStreams = streams.filter((s) => s && s.codec_type === 'subtitle');
  if (subStreams.length > 0) {
    for (const s of subStreams) {
      const rawLang = s.tags?.language || s.tags?.LANGUAGE || 'rus';
      const lang = normalizeLang(rawLang);
      if (lang) subtitlesSet.add(lang);
    }
  } else {
    if (/\b(СТ|SUB|SUBS|СУБТИТРЫ)\b/i.test(titleUpper)) {
      subtitlesSet.add('RUS');
    }
    if (/\b(ENGSUB|ENGLISH\s*SUB)\b/i.test(titleUpper)) {
      subtitlesSet.add('ENG');
    }
  }

  return {
    resolution,
    channels,
    audioTracks: audioTracks.length > 0 ? audioTracks : undefined,
    subtitles: subtitlesSet.size > 0 ? Array.from(subtitlesSet) : undefined,
    bitrate,
  };
}

export function enrichTorrentVoicesCrossMatch<T extends { title: string; hash?: string; voices?: string[] }>(items: T[]): T[] {
  if (!Array.isArray(items) || items.length === 0) return items;

  // 1. Group by hash for exact hash inheritance
  const hashVoices = new Map<string, Set<string>>();
  for (const item of items) {
    if (item.hash && Array.isArray(item.voices) && item.voices.length > 0) {
      if (!hashVoices.has(item.hash)) hashVoices.set(item.hash, new Set());
      const s = hashVoices.get(item.hash)!;
      item.voices.forEach(v => s.add(normalizeStudio(v)));
    }
  }

  // 2. Collect audio studios by voice category across all items
  const dubStudios = new Set<string>();
  const mvoStudios = new Set<string>();
  const dvoStudios = new Set<string>();
  const avoStudios = new Set<string>();

  const studioRipTypes = new Map<string, Set<string>>();
  const dubStudioCounts = new Map<string, number>();
  const mvoStudioCounts = new Map<string, number>();

  for (const item of items) {
    if (!Array.isArray(item.voices)) continue;
    const rip = getRipType(item.title);
    const hasDub = item.voices.some(v => DUB_TYPES.has(v));
    const hasMVO = item.voices.some(v => MVO_TYPES.has(v));
    const hasDVO = item.voices.some(v => DVO_TYPES.has(v));
    const hasAVO = item.voices.some(v => AVO_TYPES.has(v));

    for (const rawV of item.voices) {
      const v = normalizeStudio(rawV);
      if (isAudioStudio(v)) {
        if (hasDub) {
          dubStudios.add(v);
          dubStudioCounts.set(v, (dubStudioCounts.get(v) || 0) + 1);
        }
        if (hasMVO) {
          mvoStudios.add(v);
          mvoStudioCounts.set(v, (mvoStudioCounts.get(v) || 0) + 1);
        }
        if (hasDVO) dvoStudios.add(v);
        if (hasAVO) avoStudios.add(v);

        if (!studioRipTypes.has(v)) studioRipTypes.set(v, new Set());
        studioRipTypes.get(v)!.add(rip);
      }
    }
  }

  // 3. Enrich items
  return items.map(item => {
    const rawVoices = (item.voices || []).map(normalizeStudio);
    const voices = new Set(rawVoices);

    // A. Inherit from same hash
    if (item.hash && hashVoices.has(item.hash)) {
      hashVoices.get(item.hash)!.forEach(v => voices.add(v));
    }

    const currentStudios = Array.from(voices).filter(v => isAudioStudio(v));
    const hasStudio = currentStudios.length > 0;

    // B. If item has Dub category but no studio
    const hasDub = Array.from(voices).some(v => DUB_TYPES.has(v));
    if (hasDub && !hasStudio) {
      if (dubStudios.size === 1) {
        // Universal consensus: only one dub studio exists across all results
        dubStudios.forEach(s => voices.add(s));
      } else if (dubStudios.size > 1) {
        // Match by rip type
        const rip = getRipType(item.title);
        const matchingStudios = Array.from(dubStudios).filter(s => studioRipTypes.get(s)?.has(rip));
        if (matchingStudios.length === 1) {
          voices.add(matchingStudios[0]);
        } else {
          // If a single studio dominates >= 60% of all dubbed releases
          let totalCount = 0;
          let maxStudio = '';
          let maxCount = 0;
          for (const [st, cnt] of dubStudioCounts.entries()) {
            totalCount += cnt;
            if (cnt > maxCount) {
              maxCount = cnt;
              maxStudio = st;
            }
          }
          if (maxStudio && totalCount > 0 && maxCount / totalCount >= 0.6) {
            voices.add(maxStudio);
          }
        }
      }
    }

    // C. If item has MVO category but no studio
    const hasMVO = Array.from(voices).some(v => MVO_TYPES.has(v));
    if (hasMVO && !hasStudio) {
      if (mvoStudios.size === 1) {
        mvoStudios.forEach(s => voices.add(s));
      } else if (mvoStudios.size > 1) {
        const rip = getRipType(item.title);
        const matchingStudios = Array.from(mvoStudios).filter(s => studioRipTypes.get(s)?.has(rip));
        if (matchingStudios.length === 1) {
          voices.add(matchingStudios[0]);
        } else {
          let totalCount = 0;
          let maxStudio = '';
          let maxCount = 0;
          for (const [st, cnt] of mvoStudioCounts.entries()) {
            totalCount += cnt;
            if (cnt > maxCount) {
              maxCount = cnt;
              maxStudio = st;
            }
          }
          if (maxStudio && totalCount > 0 && maxCount / totalCount >= 0.6) {
            voices.add(maxStudio);
          }
        }
      }
    }

    // D. If item has DVO category but no studio
    const hasDVO = Array.from(voices).some(v => DVO_TYPES.has(v));
    if (hasDVO && !hasStudio) {
      if (dvoStudios.size === 1) {
        dvoStudios.forEach(s => voices.add(s));
      }
    }

    // E. If item has AVO category but no studio
    const hasAVO = Array.from(voices).some(v => AVO_TYPES.has(v));
    if (hasAVO && !hasStudio) {
      if (avoStudios.size === 1) {
        avoStudios.forEach(s => voices.add(s));
      }
    }

    return {
      ...item,
      voices: Array.from(voices),
    };
  });
}

interface TorrentFile {
  id: number;
  name: string;
  path: string;
  size: number;
  sizeFormatted: string;
  streamUrl: string;
}

function formatSize(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

function extractSubLang(filename: string): string {
  // Extract language from filename patterns like Movie.rus.srt, Movie.eng.vtt, Movie.en.srt
  const langMap: Record<string, string> = {
    rus: 'rus', ru: 'rus', russian: 'rus', рус: 'rus', русский: 'rus',
    eng: 'eng', en: 'eng', english: 'eng',
    ukr: 'ukr', uk: 'ukr', ukrainian: 'ukr',
    ger: 'ger', de: 'ger', german: 'ger',
    fre: 'fre', fr: 'fre', french: 'fre',
    spa: 'spa', es: 'spa', spanish: 'spa',
    ita: 'ita', it: 'ita', italian: 'ita',
    por: 'por', pt: 'por', portuguese: 'por',
    jpn: 'jpn', ja: 'jpn', japanese: 'jpn',
    kor: 'kor', ko: 'kor', korean: 'kor',
    chi: 'chi', zh: 'chi', chinese: 'chi',
    ara: 'ara', ar: 'ara', arabic: 'ara',
    hin: 'hin', hi: 'hin', hindi: 'hin',
  };
  const name = filename.toLowerCase();
  // Try to find language code between dots
  const parts = name.split('.');
  for (const part of parts) {
    if (langMap[part]) return langMap[part];
  }
  return 'und';
}

const JACRED_MIRRORS = [
  'http://ns3bg91xvuqfvq9h.cfhttp.top',
  'http://jacred.xyz',
  'http://jacred.me',
];

async function fetchFromJacRed(targetUrl: string, query: string, category?: string): Promise<JacRedResult[]> {
  try {
    const catParam = category ? `&category[]=${category}` : '';
    const url = `${targetUrl}/api/v2.0/indexers/all/results?query=${encodeURIComponent(query)}${catParam}`;
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { Results?: JacRedResult[] };
    return data.Results || [];
  } catch {
    return [];
  }
}

async function ensureTorrServerOptimized() {
  try {
    const torrUrl = await getActiveTorrServerUrl();
    const res = await fetch(`${torrUrl}/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'get' }),
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      const sets = (await res.json()) as any;
      const targetCacheSize = 524288000; // 500 MB cache (rock-solid buffer without underruns)
      const targetTimeout = 300; // 5 min disconnect timeout (prevents TorrServer from dropping cache when player buffers)
      if (
        sets.CacheSize !== targetCacheSize ||
        sets.TorrentDisconnectTimeout !== targetTimeout ||
        sets.RemoveCacheOnDrop !== false ||
        (sets.ConnectionsLimit && sets.ConnectionsLimit < 200) ||
        sets.ReaderReadAHead !== 90
      ) {
        await fetch(`${torrUrl}/settings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'set',
            sets: {
              CacheSize: targetCacheSize,
              ConnectionsLimit: 200,
              ReaderReadAHead: 90,
              PreloadCache: 10,
              TorrentDisconnectTimeout: targetTimeout,
              RemoveCacheOnDrop: false,
              ResponsiveMode: true,
              RetrackersMode: 1,
            },
          }),
          signal: AbortSignal.timeout(5000),
        });
        console.log('[TorrServer] Automatically optimized settings: 500MB cache, RemoveCacheOnDrop: false, 300s timeout');
      }
    }
  } catch {
    // Non-blocking if TorrServer is not yet running
  }
}

export function extractTorrentYear(title: string): number | null {
  if (!title) return null;
  // Match explicit year brackets: (2026), [2026], / 2026 /, .2026., - 2026 -
  const match = title.match(/[\(\[\/\s\.\-](\d{4})[\)\]\/\s\.\-]/);
  if (match) {
    const y = parseInt(match[1], 10);
    if (y >= 1920 && y <= 2035) return y;
  }
  // Match any 4-digit number that represents a calendar year (avoid 1080, 2160)
  const allYears = title.match(/\b(19\d{2}|20\d{2})\b/g);
  if (allYears && allYears.length > 0) {
    for (const yrStr of allYears) {
      const y = parseInt(yrStr, 10);
      if (y >= 1920 && y <= 2035 && y !== 2160) return y;
    }
  }
  return null;
}

export function normalizeTitleForMatch(text: string): string {
  return (text || '')
    .toLowerCase()
    .replace(/[._\-–—/\\:,;!?'"()\[\]{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function matchesTorrentTitle(torrentTitle: string, targetTitles: string[]): boolean {
  if (!targetTitles || targetTitles.length === 0) return true;
  const normTorrent = ' ' + normalizeTitleForMatch(torrentTitle) + ' ';

  for (const rawTarget of targetTitles) {
    if (!rawTarget || typeof rawTarget !== 'string') continue;
    const normTarget = normalizeTitleForMatch(rawTarget);
    if (!normTarget || normTarget.length < 2) continue;

    // 1. Exact phrase match with word boundaries
    if (normTorrent.includes(' ' + normTarget + ' ')) {
      return true;
    }

    // 2. If target has multiple words (e.g. "Ведьмин лес" or "Fight Club"),
    // check if all significant words appear in the torrent title
    const targetWords = normTarget.split(' ').filter((w) => w.length > 1);
    if (targetWords.length > 1) {
      const allFound = targetWords.every((w) => normTorrent.includes(' ' + w + ' '));
      if (allFound) {
        return true;
      }
    }
  }

  return false;
}

export function torrentRoutes(app: FastifyInstance) {
  // Proactively check and optimize TorrServer cache & peer limits
  ensureTorrServerOptimized().catch(() => {});
  // Search torrents via JacRed with multi-indexer aggregation & smart fallback
  app.get('/api/torrents/search', async (req, reply) => {
    const { q, alt, category, tmdbId, type, year, season, episode } = req.query as {
      q?: string;
      alt?: string;
      category?: string;
      tmdbId?: string;
      type?: string;
      year?: string;
      season?: string;
      episode?: string;
    };

    let targetYear = year ? parseInt(year, 10) : 0;
    let targetSeason = season ? parseInt(season, 10) : 0;
    let targetEpisode = episode ? parseInt(episode, 10) : 0;

    let extraAlt = alt;
    const validTitleVariants: string[] = [];
    if (q && q.trim()) validTitleVariants.push(q.trim());
    if (alt && alt.trim()) validTitleVariants.push(alt.trim());

    if (tmdbId) {
      try {
        const port = process.env.PORT || 3500;
        const metaRes: any = await fetch(`http://127.0.0.1:${port}/api/${type === 'tv' ? 'tv' : 'movies'}/${tmdbId}`, {
          signal: AbortSignal.timeout(2000),
        }).then((r) => r.json()).catch(() => null);
        if (metaRes) {
          if (!targetYear) {
            if (typeof metaRes.year === 'number' && metaRes.year > 1900) {
              targetYear = metaRes.year;
            } else if (metaRes.release_date || metaRes.first_air_date) {
              const yr = parseInt(String(metaRes.release_date || metaRes.first_air_date).slice(0, 4), 10);
              if (yr > 1900 && yr < 2100) targetYear = yr;
            }
          }
          const orig = metaRes.original_title || metaRes.originalTitle;
          if (orig && typeof orig === 'string') {
            if (!extraAlt) extraAlt = orig.trim();
            if (!validTitleVariants.includes(orig.trim())) validTitleVariants.push(orig.trim());
          }
          const ruName = metaRes.name || metaRes.title;
          if (ruName && typeof ruName === 'string' && !validTitleVariants.includes(ruName.trim())) {
            validTitleVariants.push(ruName.trim());
          }
        }
      } catch {}
    }

    if (!q) {
      return reply.code(400).send({ error: 'Query required' });
    }

    // Try to extract season & episode from query string if not passed explicitly
    if (!targetSeason && q) {
      const sMatch = q.match(/\bS(\d{1,2})\b/i) || q.match(/(\d{1,2})\s*сезон/i) || q.match(/сезон\s*(\d{1,2})\b/i);
      if (sMatch) targetSeason = parseInt(sMatch[1], 10);
    }
    if (!targetEpisode && q) {
      const eMatch = q.match(/\bE(\d{1,3})\b/i) || q.match(/(\d{1,3})\s*(?:сери[яий]|выпуск)/i) || q.match(/(?:сери[яий]|выпуск)\s*(\d{1,3})\b/i);
      if (eMatch) targetEpisode = parseInt(eMatch[1], 10);
    }

    try {
      const activeUrl = jacredUrl;
      const mirrors = [activeUrl, ...JACRED_MIRRORS.filter((m) => m !== activeUrl)];

      // 1. Primary search
      let rawResults = await fetchFromJacRed(mirrors[0], q, category);

      // If primary mirror returned 0, try secondary mirror
      if (rawResults.length === 0 && mirrors.length > 1) {
        rawResults = await fetchFromJacRed(mirrors[1], q, category);
      }

      // 2. If results are few (< 15), generate smart query variants
      if (rawResults.length < 15) {
        const extraQueries: string[] = [];

        // Alternative title (e.g. original English or localized title)
        if (extraAlt && extraAlt.trim() && extraAlt.trim().toLowerCase() !== q.trim().toLowerCase()) {
          extraQueries.push(extraAlt.trim());
        }

        // Fetch English title / alternative titles from TMDB if tmdbId provided
        if (tmdbId) {
          try {
            const mediaT = type === 'tv' ? 'tv' : 'movie';
            const headers: Record<string, string> = {};
            if (config.tmdb.token) headers['Authorization'] = `Bearer ${config.tmdb.token}`;
            const [enRes, altRes] = await Promise.all([
              fetch(`https://api.themoviedb.org/3/${mediaT}/${tmdbId}?language=en-US`, { headers, signal: AbortSignal.timeout(4000) })
                .then((r) => r.json())
                .catch(() => null),
              fetch(`https://api.themoviedb.org/3/${mediaT}/${tmdbId}/alternative_titles`, { headers, signal: AbortSignal.timeout(4000) })
                .then((r) => r.json())
                .catch(() => null),
            ]);
            if (enRes) {
              if (!targetYear) {
                const dateStr = String(enRes.release_date || enRes.first_air_date || '');
                if (dateStr && dateStr.length >= 4) {
                  const parsedY = parseInt(dateStr.slice(0, 4), 10);
                  if (parsedY > 1900 && parsedY < 2100) {
                    targetYear = parsedY;
                  }
                }
              }
              if (enRes.title || enRes.name) {
                const enTitle = String(enRes.title || enRes.name).trim();
                if (!validTitleVariants.includes(enTitle)) validTitleVariants.push(enTitle);
                if (enTitle.toLowerCase() !== q.trim().toLowerCase() && !extraQueries.includes(enTitle)) {
                  extraQueries.push(enTitle);
                }
              }
            }
            const altList = altRes ? (altRes.titles || altRes.results || []) : [];
            for (const item of altList) {
              const aTitle = String(item.title || item.name || '').trim();
              if (aTitle && !validTitleVariants.includes(aTitle)) {
                validTitleVariants.push(aTitle);
              }
              if (aTitle && aTitle.toLowerCase() !== q.trim().toLowerCase() && !extraQueries.includes(aTitle)) {
                extraQueries.push(aTitle);
              }
            }
          } catch {}
        }

        // Franchise and popular tracker naming variants (e.g. "Comedy Club" <-> "Новый Comedy Club" <-> "Камеди Клаб")
        const franchiseRules: Array<{ test: RegExp; expansions: string[] }> = [
          {
            test: /\b(камеди\s*клаб|comedy\s*club|новый\s*comedy\s*club|новый\s*камеди\s*клаб)\b/i,
            expansions: ['новый comedy club', 'comedy club', 'новый камеди клаб', 'камеди клаб'],
          },
          {
            test: /\b(стендап|стэндап|stand\s*up|standup)\b/i,
            expansions: ['stand up', 'стендап', 'stand up brand new', 'standup'],
          },
          {
            test: /\b(comedy\s*woman|камеди\s*вум[ае]н)\b/i,
            expansions: ['comedy woman', 'камеди вумен', 'камеди вуман'],
          },
          {
            test: /\b(comedy\s*батт?л|камеди\s*батт?л|comedy\s*battle)\b/i,
            expansions: ['comedy battle', 'камеди баттл', 'comedy батл'],
          },
          {
            test: /\b(импровизаци[яи]|импровизаторы)\b/i,
            expansions: ['импровизация', 'импровизаторы'],
          },
          {
            test: /\b(однажды\s*в\s*россии)\b/i,
            expansions: ['однажды в россии'],
          },
        ];

        for (const rule of franchiseRules) {
          if (rule.test.test(q) || (alt && rule.test.test(alt))) {
            for (const exp of rule.expansions) {
              const fullExp = targetSeason > 0 ? `${exp} ${targetSeason} сезон` : exp;
              if (fullExp.toLowerCase() !== q.trim().toLowerCase() && !extraQueries.includes(fullExp)) {
                extraQueries.push(fullExp);
              }
            }
          }
        }

        // Cyrillic-to-English phonetic loanwords mapping (e.g. "Камеди Клаб" -> "Comedy Club")
        const loanwordMap: Record<string, string> = {
          'камеди': 'comedy',
          'клаб': 'club',
          'шоу': 'show',
          'лайв': 'live',
          'батл': 'battle',
          'батлл': 'battle',
          'баттл': 'battle',
          'стэндап': 'standup',
          'стендап': 'standup',
          'бойз': 'boys',
          'герлз': 'girls',
          'пацаны': 'the boys',
        };
        const words = q.toLowerCase().split(/\s+/);
        let hasLoanword = false;
        const convertedWords = words.map((w) => {
          const cleanW = w.replace(/[^\w\u0400-\u04FF]/g, '');
          if (loanwordMap[cleanW]) {
            hasLoanword = true;
            return loanwordMap[cleanW];
          }
          return w;
        });
        if (hasLoanword) {
          const loanQuery = convertedWords.join(' ').trim();
          if (loanQuery.toLowerCase() !== q.trim().toLowerCase() && !extraQueries.includes(loanQuery)) {
            extraQueries.push(loanQuery);
          }
        }

        // Replace Roman numerals with Arabic numerals
        const withArabic = q
          .replace(/(^|[\s.,])VIII([\s.,]|$)/gi, '$18$2')
          .replace(/(^|[\s.,])VII([\s.,]|$)/gi, '$17$2')
          .replace(/(^|[\s.,])VI([\s.,]|$)/gi, '$16$2')
          .replace(/(^|[\s.,])IV([\s.,]|$)/gi, '$14$2')
          .replace(/(^|[\s.,])V([\s.,]|$)/gi, '$15$2')
          .replace(/(^|[\s.,])III([\s.,]|$)/gi, '$13$2')
          .replace(/(^|[\s.,])II([\s.,]|$)/gi, '$12$2');
        if (withArabic !== q) extraQueries.push(withArabic.trim());

        // Subtitle split by colon or em-dash (e.g. "Человек-паук: Новый день")
        if (q.includes(':') || q.includes(' — ') || q.includes(' - ')) {
          const parts = q.split(/\s*[:—]\s*|\s+-\s+/);
          const mainTitle = parts[0]?.trim();
          const subTitle = parts.slice(1).join(' ').trim();
          if (mainTitle && mainTitle.length >= 3 && mainTitle !== q) {
            if (targetYear > 0) {
              extraQueries.push(`${mainTitle} ${targetYear}`);
            }
            if (subTitle && subTitle.length >= 3) {
              extraQueries.push(`${mainTitle} ${subTitle}`);
            }
          }
        }

        // Run extra queries in parallel
        if (extraQueries.length > 0) {
          const extraResults = await Promise.all(
            extraQueries.slice(0, 8).map((query) => fetchFromJacRed(mirrors[0], query, category))
          );
          for (const resList of extraResults) {
            rawResults.push(...resList);
          }
        }
      }

      // Deduplicate by magnet hash or guid and filter by year relevance
      const seen = new Set<string>();
      let results: TorrentItem[] = [];

      // Expand main parts for multi-title queries (e.g. "Человек-паук: Нет пути домой" -> "Человек-паук")
      for (const t of [...validTitleVariants]) {
        if (t.includes(':') || t.includes(' — ') || t.includes(' - ')) {
          const mainPart = t.split(/\s*[:—]\s*|\s+-\s+/)[0]?.trim();
          if (mainPart && mainPart.length >= 3 && !validTitleVariants.includes(mainPart)) {
            validTitleVariants.push(mainPart);
          }
        }
      }

      for (const r of rawResults) {
        const link = r.MagnetUri || r.Link || '';
        if (!link) continue;
        const key = link.startsWith('magnet:') ? link.split('&')[0].toLowerCase() : (r.Guid || r.Title);
        if (seen.has(key)) continue;
        seen.add(key);

        if (type === 'movie') {
          const isExplicitSeries =
            /\b\d{1,2}\s*сезон/i.test(r.Title) ||
            /сезон[а-я]*\s*[:.]?\s*\d{1,2}\b/i.test(r.Title) ||
            /[\[(]\s*s0*\d{1,2}(?:\s*-\s*s0*\d{1,2})?\s*[\])]/i.test(r.Title) ||
            /\bs0*\d{1,2}(?:e\d+)?\b/i.test(r.Title) ||
            /\bсери[яий]\s*[:#№]?\s*\d+\s*[-–—]\s*\d+/i.test(r.Title) ||
            /серии\s*:\s*\d+\s*[-–—]\s*\d+/i.test(r.Title) ||
            /\b\d+\s*[-–—]\s*\d+\s*сери/i.test(r.Title) ||
            /\b\d+\s*сери[яий]\b/i.test(r.Title);
          if (isExplicitSeries) {
            continue;
          }
        }

        if (type === 'tv') {
          const hasTvMarker =
            /\b\d{1,2}\s*сезон/i.test(r.Title) ||
            /сезон[а-я]*\s*[:.]?\s*\d{1,2}\b/i.test(r.Title) ||
            /[\[(]\s*s0*\d{1,2}(?:\s*-\s*s0*\d{1,2})?\s*[\])]/i.test(r.Title) ||
            /\bs0*\d{1,2}(?:e\d+)?\b/i.test(r.Title) ||
            /\bсери[яий]\b/i.test(r.Title) ||
            /\bseries\b/i.test(r.Title) ||
            /\bсериал\b/i.test(r.Title);

          const isMovieCollection =
            /\b(коллекция|антология|трилогия|квадрология|тетралогия|дилогия|пенталогия)\b/i.test(r.Title) ||
            /\bcomplete\s*(?:\d+[-–—\s]*)?film\s*collection\b/i.test(r.Title) ||
            /\bcomplete\s*collection\b/i.test(r.Title) ||
            /\b\d+\s*фильм[а-я]*\b/i.test(r.Title);

          if (isMovieCollection && !hasTvMarker) {
            continue;
          }
        }

        // Validate title relevance (Word/Phrase Match) to discard off-target torrents
        if (validTitleVariants.length > 0 && !matchesTorrentTitle(r.Title, validTitleVariants)) {
          continue;
        }

        const torrentYear = extractTorrentYear(r.Title);
        if (targetYear > 0) {
          if (type === 'tv') {
            // TV series span multiple years, have reboots, multi-year packs (e.g. 2005-2017).
            // But if a torrent has explicit years ending BEFORE targetYear - 1 (e.g. 2001-2011 for a 2026 series)
            // and contains no season markers, it is guaranteed to be an older film/predecessor, NOT this TV show!
            const allYears = r.Title.match(/\b(19\d{2}|20\d{2})\b/g);
            if (allYears && allYears.length > 0) {
              const parsedYears = allYears.map((y) => parseInt(y, 10)).filter((y) => y >= 1920 && y <= 2035 && y !== 2160 && y !== 1080);
              if (parsedYears.length > 0) {
                const maxYear = Math.max(...parsedYears);
                const hasSeasonMarker =
                  /\b\d{1,2}\s*сезон/i.test(r.Title) ||
                  /сезон[а-я]*\s*[:.]?\s*\d{1,2}\b/i.test(r.Title) ||
                  /[\[(]\s*s0*\d{1,2}(?:\s*-\s*s0*\d{1,2})?\s*[\])]/i.test(r.Title) ||
                  /\bs0*\d{1,2}(?:e\d+)?\b/i.test(r.Title);
                if (maxYear < targetYear - 1 && !hasSeasonMarker) {
                  continue;
                }
              }
            }
          } else if (torrentYear !== null) {
            // For movies: if the torrent specifies an explicit year that is > 1 year away (e.g. 1993 vs 2026),
            // it is guaranteed to be a different movie. Exclude it!
            const yearDiff = Math.abs(torrentYear - targetYear);
            if (yearDiff > 1) {
              continue;
            }
          }
        }

        const magLink = r.MagnetUri || r.Link || '';
        const hashMatch = magLink.match(/xt=urn:btih:([a-zA-Z0-9]+)/i);
        const torrentHash = hashMatch ? hashMatch[1].toLowerCase() : '';

        const initialVoices = extractTorrentVoices(r.Title, r.info?.voices);
        const meta = extractTorrentMediaMetadata(r, initialVoices);

        results.push({
          id: r.Guid || key,
          title: r.Title,
          tracker: Array.isArray(r.Tracker) ? r.Tracker.join(', ') : r.Tracker,
          category: r.CategoryDesc || 'Unknown',
          size: r.Size,
          sizeFormatted: formatSize(r.Size),
          seeders: r.Seeders || 0,
          peers: r.Peers || 0,
          magnet: magLink,
          link: r.Link || '',
          details: r.Details || '',
          date: r.PublishDate,
          hash: torrentHash,
          voices: initialVoices,
          resolution: meta.resolution,
          channels: meta.channels,
          audioTracks: meta.audioTracks,
          subtitles: meta.subtitles,
          bitrate: meta.bitrate,
        });
      }

      function scoreTorrentItem(t: TorrentItem): number {
        let score = t.seeders || 0;
        const title = (t.title || '').toUpperCase();
        const tracker = (t.tracker || '').toLowerCase();
        const hasTrackers = Boolean(t.magnet && t.magnet.includes('&tr='));

        if (targetSeason > 0) {
          // Check season range e.g. 1-25 сезон, 1-45 seasons
          const rangeMatch = t.title.match(/(\d+)\s*[-–—]\s*(\d+)\s*(сезон|season)/i) ||
                             t.title.match(/(сезон[ыа]?|seasons?)\s*[:.]?\s*(\d+)\s*[-–—]\s*(\d+)/i);
          let inRange = false;
          if (rangeMatch) {
            const s1 = parseInt(rangeMatch[1] || rangeMatch[2], 10);
            const s2 = parseInt(rangeMatch[2] || rangeMatch[3], 10);
            const minS = Math.min(s1, s2);
            const maxS = Math.max(s1, s2);
            if (targetSeason >= minS && targetSeason <= maxS) {
              inRange = true;
              score += 6000;
            }
          }

          // Exact season match: e.g. 22 сезон, сезон 22, s22, 22х.., 22x..
          const isExactSeason =
            new RegExp(`\\b${targetSeason}\\s*сезон`, 'i').test(t.title) ||
            new RegExp(`сезон[а-я]*\\s*[:.]?\\s*${targetSeason}\\b`, 'i').test(t.title) ||
            new RegExp(`s0*${targetSeason}(?![0-9])`, 'i').test(t.title) ||
            new RegExp(`\\b0*${targetSeason}[xх]\\d+`, 'i').test(t.title) ||
            new RegExp(`season\\s*0*${targetSeason}\\b`, 'i').test(t.title);

          if (isExactSeason) {
            score += 15000;
          }

          // If neither exact season nor range match, check if it explicitly mentions OTHER season(s)
          if (!isExactSeason && !inRange) {
            const otherSeasonMatch = t.title.match(/\b(\d{1,2})\s*сезон/i) ||
                                     t.title.match(/сезон[а-я]*\s*[:.]?\s*(\d{1,2})\b/i) ||
                                     t.title.match(/\bs0*(\d{1,2})(?![0-9])/i) ||
                                     t.title.match(/\b0*(\d{1,2})[xх]\d+/i);
            if (otherSeasonMatch) {
              const otherS = parseInt(otherSeasonMatch[1], 10);
              if (otherS !== targetSeason) {
                // Heavily penalize releases of wrong seasons so they drop out
                score -= 100000;
              }
            } else {
              // Unspecified season in TV series
              score -= 5000;
            }
          }

          // Episode scoring
          if (targetEpisode > 0) {
            const exactEp =
              new RegExp(`\\b0*${targetEpisode}\\s*(?:выпуск|сери[яий]|эпизод)`, 'i').test(t.title) ||
              new RegExp(`(?:выпуск|сери[яий]|эпизод)\\s*[:#№]?\\s*0*${targetEpisode}\\b`, 'i').test(t.title) ||
              new RegExp(`\\b0*${targetSeason}[xх]0*${targetEpisode}\\b`, 'i').test(t.title) ||
              new RegExp(`s0*${targetSeason}e0*${targetEpisode}\\b`, 'i').test(t.title) ||
              new RegExp(`\\bep?0*${targetEpisode}\\b`, 'i').test(t.title);

            // Check season & episode pack ranges, e.g. [05x01-08], s05e01-08, 05х01-08, 1-8 серии, 1-8 из 16
            const sxRangeMatch =
              t.title.match(/(?:\[|\b)(?:s0*(\d{1,2})[._\-\s]*e|0*(\d{1,2})[xх])0*(\d{1,3})\s*[-–—]\s*(?:e|0*)(\d{1,3})\b/i);
            const epRangeMatch =
              t.title.match(/(\d+)\s*[-–—]\s*(\d+)\s*(?:выпуск|сери)/i) ||
              t.title.match(/(?:выпуск|сери[яий]|эпизод[ыа]?)\s*[:#№]?\s*(\d+)\s*[-–—]\s*(\d+)/i) ||
              t.title.match(/(\d+)\s*[-–—]\s*(\d+)\s*из\s*\d+/i);

            if (exactEp) {
              score += 12000; // Best match: specific episode!
            } else if (sxRangeMatch) {
              const sxSeason = parseInt(sxRangeMatch[1] || sxRangeMatch[2], 10);
              if (!targetSeason || sxSeason === targetSeason) {
                const e1 = parseInt(sxRangeMatch[3], 10);
                const e2 = parseInt(sxRangeMatch[4], 10);
                const minE = Math.min(e1, e2);
                const maxE = Math.max(e1, e2);
                if (targetEpisode >= minE && targetEpisode <= maxE) {
                  score += 8000; // Pack containing this episode
                  if (targetEpisode === maxE) {
                    score += 4000; // Latest released episode in ongoing season!
                  }
                } else {
                  score -= 35000; // Pack lacks this episode (e.g. 01-03 when asking for 08)
                }
              }
            } else if (epRangeMatch) {
              const e1 = parseInt(epRangeMatch[1], 10);
              const e2 = parseInt(epRangeMatch[2], 10);
              const minE = Math.min(e1, e2);
              const maxE = Math.max(e1, e2);
              if (targetEpisode >= minE && targetEpisode <= maxE) {
                score += 8000; // Pack containing the episode
                if (targetEpisode === maxE) {
                  score += 3000;
                }
              } else {
                score -= 35000; // Pack does NOT contain the episode
              }
            } else {
              const otherEpMatch = t.title.match(/\b(\d{1,3})\s*(?:выпуск|сери[яий]|эпизод)/i) ||
                                   t.title.match(/(?:выпуск|сери[яий]|эпизод)\s*[:#№]?\\s*(\d{1,3})\b/i);
              if (otherEpMatch && parseInt(otherEpMatch[1], 10) !== targetEpisode) {
                score -= 25000;
              }
            }
          }
        }

        if (targetYear > 0) {
          const torrentYear = extractTorrentYear(t.title);
          if (torrentYear !== null) {
            if (type === 'tv') {
              if (torrentYear < targetYear - 1) {
                // TV series released prior to this show's inception are older franchises/reboots (e.g. 2005 cartoon vs 2024 series)
                score -= 40000;
              } else if (torrentYear >= targetYear) {
                score += 300;
              }
            } else {
              const diff = Math.abs(torrentYear - targetYear);
              if (diff === 0) {
                score += 2000;
              } else if (diff === 1) {
                score += 1000;
              } else {
                score -= 10000;
              }
            }
          }
        }

        if (tracker.includes('rutracker')) score += 500;
        if (tracker.includes('rutor')) score += 350;
        if (tracker.includes('nnm')) score += 300;
        if (hasTrackers) score += 200;

        if (tracker === 'kinozal' && !hasTrackers) score -= 1000;

        if (title.includes('1080P') || title.includes('WEB-DL') || title.includes('BDRIP') || title.includes('REMUX')) score += 250;
        if (type === 'tv') {
          if (/\b\d+\s*[-–—]\s*\d+\s*(выпуск|сери)/i.test(title)) score += 150;
        } else if (type === 'movie') {
          const isSeriesTorrent =
            /\b\d{1,2}\s*сезон/i.test(t.title) ||
            /сезон[а-я]*\s*[:.]?\s*\d{1,2}\b/i.test(t.title) ||
            /[\[(]\s*s0*\d{1,2}(?:\s*-\s*s0*\d{1,2})?\s*[\])]/i.test(t.title) ||
            /\bs0*\d{1,2}(?:e\d+)?\b/i.test(t.title) ||
            /\bсери[яий]\s*[:#№]?\s*\d+\s*[-–—]\s*\d+/i.test(t.title) ||
            /серии\s*:\s*\d+\s*[-–—]\s*\d+/i.test(t.title) ||
            /\b\d+\s*[-–—]\s*\d+\s*сери/i.test(t.title) ||
            /\b\d+\s*сери[яий]\b/i.test(t.title);
          if (isSeriesTorrent) {
            score -= 50000;
          }
        }

        // Native MKV / MP4 container bonus (direct HW playback on TV, 0% CPU on server)
        if (title.includes('.MKV') || title.includes('[MKV]') || title.includes('.MP4') || title.includes('[MP4]') || title.includes('HEVC') || title.includes('H.264') || title.includes('AVC')) score += 300;

        // SD / SATRip / AVI penalty (requires server transcoding, avoid if MKV exists)
        if (title.includes('SATRIP') || title.includes('TVRIP') || title.includes('XVID') || title.includes('DIVX') || title.includes('.AVI') || title.includes('[AVI]')) score -= 500;

        return score;
      }

      results = enrichTorrentVoicesCrossMatch(results);

      for (const item of results) {
        if (Array.isArray(item.audioTracks) && Array.isArray(item.voices)) {
          const ruTrack = item.audioTracks.find((t) => t.lang === 'RUS');
          if (ruTrack && !ruTrack.title) {
            const studio = item.voices.find((v) => isAudioStudio(v));
            if (studio) {
              ruTrack.title = studio;
            } else {
              const cat = item.voices.find((v) => isVoiceCategory(v));
              if (cat) ruTrack.title = cat;
            }
          }
        }
      }

      results.sort((a, b) => scoreTorrentItem(b) - scoreTorrentItem(a));

      let finalResults = results;
      if (targetSeason > 0) {
        finalResults = results.filter((r) => scoreTorrentItem(r) > 0);
      }

      reply.header('Cache-Control', 'no-cache, no-store, must-revalidate');
      reply.header('Pragma', 'no-cache');
      reply.header('Expires', '0');
      return { results: finalResults, torrents: finalResults };
    } catch (err: any) {
      console.error('JacRed search error:', err.message);
      return reply.code(500).send({ error: err.message });
    }
  });

  // Stream torrent via TorrServer (correct flow: add → stat → play)
  app.post('/api/torrents/stream', async (req, reply) => {
    const { magnet, title } = req.body as { magnet?: string; title?: string };

    if (!magnet) {
      return reply.code(400).send({ error: 'Magnet link required' });
    }

    try {
      // Ensure trackers are present so TorrServer is not relying solely on DHT
      let targetMagnet = magnet;
      for (const tr of FALLBACK_PUBLIC_TRACKERS) {
        if (!targetMagnet.includes(encodeURIComponent(tr)) && !targetMagnet.includes(tr)) {
          targetMagnet += `&tr=${encodeURIComponent(tr)}`;
        }
      }

      // Step 1: Add torrent to TorrServer (ephemeral, not saved to DB)
      const torrUrl = await getActiveTorrServerUrl();
      const addRes = await fetch(`${torrUrl}/torrents`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'add',
          link: targetMagnet,
          title: title || 'Unknown',
          poster: '',
          save_to_db: false,
        }),
        signal: AbortSignal.timeout(15000),
      });

      if (!addRes.ok) {
        const errText = await addRes.text();
        return reply.code(502).send({ error: `TorrServer ошибка добавления: ${errText || addRes.statusText}` });
      }

      const addData = await addRes.json() as { hash?: string };
      const hash = addData.hash;

      if (!hash) {
        return reply.code(500).send({ error: 'Не получен хэш торрента от TorrServer' });
      }

      // Step 2: Get file list via stat endpoint with retry to give TorrServer time to retrieve metadata
      let stat: {
        file_stats?: Array<{ id: number; path: string; length: number }>;
        hash?: string;
        name?: string;
        stat?: number;
      } = {};

      const maxAttempts = 10;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        try {
          const statRes = await fetch(`${torrUrl}/stream?link=${hash}&index=-1&stat`, {
            signal: AbortSignal.timeout(8000),
          });
          if (statRes.ok) {
            stat = await statRes.json() as any;
            if (stat.file_stats && stat.file_stats.length > 0) {
              break;
            }
          }
        } catch (statErr: any) {
          console.warn(`Stat fetch attempt ${attempt + 1} failed:`, statErr.message);
        }

        if (attempt < maxAttempts - 1) {
          await new Promise((r) => setTimeout(r, 1200));
        }
      }

      if (!stat.file_stats?.length) {
        return reply.code(200).send({
          hash,
          name: title,
          files: [],
          pending: true,
          error: 'Поиск пиров и загрузка метаданных торрента... Повторите попытку через пару секунд.',
        });
      }

      // Find video and subtitle files
      const videoExtensions = ['.mkv', '.mp4', '.avi', '.mov', '.wmv', '.flv', '.webm', '.ts', '.m4v'];
      const subtitleExtensions = ['.srt', '.vtt', '.ass', '.ssa', '.sub', '.sup'];

      const videoFiles = stat.file_stats.filter((f) => {
        const ext = f.path.toLowerCase().split('.').pop();
        return ext && videoExtensions.some((ve) => ext.endsWith(ve.replace('.', '')));
      });

      const subtitleFiles = stat.file_stats.filter((f) => {
        const ext = f.path.toLowerCase().split('.').pop();
        return ext && subtitleExtensions.some((se) => ext.endsWith(se.replace('.', '')));
      });

      // Associate subtitles with video files by name matching
      const files: TorrentFile[] = videoFiles.map((f) => {
        const videoName = f.path.replace(/\.[^.]+$/, ''); // remove extension
        const videoDir = f.path.substring(0, f.path.lastIndexOf('/'));
        const baseName = videoName.split('/').pop() || videoName;

        // Find matching subtitle files
        const matchingSubs = subtitleFiles.filter((sf) => {
          const subName = sf.path.replace(/\.[^.]+$/, '');
          const subBase = subName.split('/').pop() || subName;
          const subDir = sf.path.substring(0, sf.path.lastIndexOf('/'));
          // Match by: same directory + subtitle name starts with video name
          // Or: subtitle name contains video name (for patterns like Movie.rus.srt)
          return subDir === videoDir && (
            subBase.startsWith(baseName) ||
            subBase.toLowerCase().includes(baseName.toLowerCase())
          );
        }).map((sf) => ({
          id: sf.id,
          name: sf.path.split('/').pop() || sf.path,
          path: sf.path,
          url: `/api/torrents/subtitle-file?link=${encodeURIComponent(magnet)}&index=${sf.id}`,
          lang: extractSubLang(sf.path),
        }));

        const fileName = f.path.split('/').pop() || f.path;
        const ext = fileName.includes('.') ? fileName.substring(fileName.lastIndexOf('.')) : '.mkv';
        const isAvi = ext.toLowerCase() === '.avi';
        const directProxyUrl = `/api/torrents/proxy/video${ext}?link=${encodeURIComponent(magnet)}&index=${f.id}`;

        return {
          id: f.id,
          name: fileName,
          path: f.path,
          size: f.length,
          streamUrl: directProxyUrl,
          directUrl: directProxyUrl,
          hlsUrl: `/api/torrents/hls/stream.m3u8?link=${encodeURIComponent(magnet)}&index=${f.id}${isAvi ? '&vcodec=h264' : ''}`,
          externalSubs: matchingSubs,
        } as any;
      });

      return {
        hash,
        name: stat.name || title,
        files,
      };
    } catch (err: any) {
      console.error('TorrServer stream error:', err);
      const isConnectionError =
        err.message?.includes('fetch failed') ||
        err.code === 'ECONNREFUSED' ||
        err.cause?.code === 'ECONNREFUSED' ||
        err.name === 'TimeoutError' ||
        err.name === 'AbortError';

      const errorMsg = isConnectionError
        ? `Не удалось подключиться к TorrServer (${TORRSERVER_URL}). Проверьте, что TorrServer запущен и доступен.`
        : (err.message || 'Ошибка обработки торрента');

      return reply.code(502).send({ error: errorMsg });
    }
  });

  // Track active proxy torrent requests to prevent premature TorrServer drops
  const activeProxyTorrents = new Map<string, number>();

  // Proxy TorrServer streams (direct) — supports Range & container hint for AVPlay seeking
  const handleTorrentProxy = async (req: any, reply: any) => {
    const { link, index } = req.query as { link?: string; index?: string };
    const filename = req.params?.filename || 'video.mkv';

    if (!link) {
      return reply.code(400).send({ error: 'link parameter required' });
    }

    const hashMatch = link.match(/xt=urn:btih:([a-zA-Z0-9]+)/i);
    const proxyHash = hashMatch ? hashMatch[1].toLowerCase() : undefined;
    if (proxyHash) {
      activeProxyTorrents.set(proxyHash, Date.now());
    }

    const baseTorrUrl = await getActiveTorrServerUrl();
    const torrUrl = new URL(`${baseTorrUrl}/stream/${encodeURIComponent(filename)}?link=${encodeURIComponent(link)}&index=${index || 0}&play`);

    const headers: Record<string, string | string[]> = {};
    if (req.headers.range) {
      headers['range'] = req.headers.range;
    }
    if (req.headers['user-agent']) {
      headers['user-agent'] = req.headers['user-agent'];
    }

    return new Promise<void>((resolve) => {
      const proxyReq = http.request(torrUrl, {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headers,
      }, (proxyRes) => {
        // Forward all headers from TorrServer with CORS and DLNA seeking indicators
        const resHeaders: Record<string, any> = { ...proxyRes.headers };
        resHeaders['access-control-allow-origin'] = '*';
        resHeaders['access-control-allow-methods'] = 'GET, HEAD, OPTIONS';
        resHeaders['access-control-allow-headers'] = 'Range, Content-Range';
        resHeaders['access-control-expose-headers'] = 'Content-Length, Content-Range, transfermode.dlna.org, contentfeatures.dlna.org, Accept-Ranges';
        if (!resHeaders['accept-ranges']) {
          resHeaders['accept-ranges'] = 'bytes';
        }
        if (!resHeaders['transfermode.dlna.org']) {
          resHeaders['transfermode.dlna.org'] = 'Streaming';
        }

        reply.raw.writeHead(proxyRes.statusCode || 200, resHeaders);

        if (req.method === 'HEAD') {
          reply.raw.end();
          resolve();
          return;
        }

        proxyRes.on('data', () => {
          if (proxyHash) activeProxyTorrents.set(proxyHash, Date.now());
        });

        proxyRes.pipe(reply.raw);
        proxyRes.on('end', () => {
          if (proxyHash) activeProxyTorrents.delete(proxyHash);
          resolve();
        });
        proxyRes.on('error', (err) => {
          if (proxyHash) activeProxyTorrents.delete(proxyHash);
          console.error('[Proxy] TorrServer stream pipe error:', err.message);
          resolve();
        });
      });

      req.raw.on('close', () => {
        if (proxyHash) activeProxyTorrents.delete(proxyHash);
        try { proxyReq.destroy(); } catch {}
      });

      proxyReq.on('error', (err) => {
        if (proxyHash) activeProxyTorrents.delete(proxyHash);
        console.error('[Proxy] TorrServer proxy request error:', err.message);
        if (!reply.raw.headersSent) {
          reply.code(502).send({ error: 'TorrServer connection error' });
        }
        resolve();
      });

      proxyReq.end();
    });
  };

  app.route({ method: ['GET', 'HEAD'], url: '/api/torrents/proxy', handler: handleTorrentProxy });
  app.route({ method: ['GET', 'HEAD'], url: '/api/torrents/proxy/:filename', handler: handleTorrentProxy });

  // In-memory caches for tracks and duration to avoid redundant FFprobe runs against TorrServer
  const torrentTracksCache = new Map<string, { data: any; expires: number }>();
  const torrentDurationCache = new Map<string, { data: any; expires: number }>();

  // Get audio and subtitle track info via FFprobe
  app.get('/api/torrents/tracks', async (req, reply) => {
    const { link, index } = req.query as { link?: string; index?: string };

    if (!link) {
      return reply.code(400).send({ error: 'link required' });
    }

    const cacheKey = `${link}-${index || 0}`;
    const cached = torrentTracksCache.get(cacheKey);
    if (cached && cached.expires > Date.now()) {
      return cached.data;
    }

    try {
      const torrUrl = await getActiveTorrServerUrl();
      const idx = safeTorrentIndex(index);
      const streamUrl = `${torrUrl}/stream?link=${encodeURIComponent(link)}&index=${idx}&play`;
      const { stdout: probe } = await execFileAsync(
        'ffprobe',
        ['-v', 'quiet', '-print_format', 'json', '-show_streams', '-probesize', '5000000', '-analyzeduration', '5000000', streamUrl],
        { timeout: 12000, maxBuffer: 1024 * 1024 }
      );
      const streams = JSON.parse(probe).streams || [];

      const langMap: Record<string, string> = { rus: 'Русский', ukr: 'Украинский', eng: 'English', und: 'Неизвестно' };
      const codecMap: Record<string, string> = {
        aac: 'AAC', ac3: 'AC3', eac3: 'EAC3', dts: 'DTS', truehd: 'TrueHD',
        mp3: 'MP3', flac: 'FLAC', opus: 'Opus', vorbis: 'Vorbis', pcm: 'PCM',
      };
      const channelMap: Record<number, string> = { 1: 'Mono', 2: 'Stereo', 6: '5.1', 8: '7.1' };

      const audioTracks = streams
        .filter((s: any) => s.codec_type === 'audio')
        .map((s: any, i: number) => {
          const lang = langMap[s.tags?.language] || s.tags?.language || 'Неизвестно';
          const codec = codecMap[s.codec_name?.toLowerCase()] || s.codec_name?.toUpperCase() || '';
          const channels = channelMap[s.channels] || (s.channels ? `${s.channels}ch` : '');
          const title = s.tags?.title || '';
          // Build descriptive name: "Русский DTS 5.1" or "Русский (author) DTS 5.1"
          let name = lang;
          if (title && title !== s.tags?.language) name += ` (${title})`;
          if (codec) name += ` ${codec}`;
          if (channels) name += ` ${channels}`;
          return { id: i, lang: s.tags?.language || 'und', name, codec: s.codec_name, channels: s.channels || 2 };
        });

      const subtitleTracks = streams
        .filter((s: any) => s.codec_type === 'subtitle')
        .map((s: any, i: number) => ({
          id: i,
          lang: s.tags?.language || 'und',
          name: s.tags?.title || langMap[s.tags?.language] || s.tags?.language || `Субтитры ${i + 1}`,
          codec: s.codec_name,
        }));

      const result = { audioTracks, subtitleTracks };
      setBoundedMap(torrentTracksCache, cacheKey, { data: result, expires: Date.now() + 24 * 3600 * 1000 }, 500);
      return result;
    } catch (err: any) {
      console.warn('Track probe warning:', err.message);
      return {
        audioTracks: [{ id: 0, lang: 'und', name: 'Основная аудиодорожка', channels: 2 }],
        subtitleTracks: [],
      };
    }
  });

  // Get video duration using FFprobe
  app.get('/api/torrents/duration', async (req, reply) => {
    const { link, index } = req.query as { link?: string; index?: string };

    if (!link) {
      return reply.code(400).send({ error: 'link parameter required' });
    }

    const cacheKey = `${link}-${index || 0}`;
    const cached = torrentDurationCache.get(cacheKey);
    if (cached && cached.expires > Date.now()) {
      return cached.data;
    }

    try {
      const torrUrl = await getActiveTorrServerUrl();
      const idx = safeTorrentIndex(index);
      const streamUrl = `${torrUrl}/stream?link=${encodeURIComponent(link)}&index=${idx}&play`;

      // Try to get accurate duration with large probesize
      let dur = 0;

      // Method 1: format-level duration with large probesize
      try {
        const { stdout: fmtResult } = await execFileAsync(
          'ffprobe',
          ['-v', 'quiet', '-print_format', 'json', '-show_format', '-probesize', '1000000', '-analyzeduration', '1000000', streamUrl],
          { timeout: 25000 }
        );
        const fmtData = JSON.parse(fmtResult);
        dur = parseFloat(fmtData.format?.duration || '0');
      } catch {}

      // Method 2: stream-level duration if format is wrong
      if (dur <= 0) {
        try {
          const { stdout: streamResult } = await execFileAsync(
            'ffprobe',
            ['-v', 'quiet', '-print_format', 'json', '-show_streams', '-select_streams', 'v:0', streamUrl],
            { timeout: 30000 }
          );
          const streamData = JSON.parse(streamResult);
          const videoStream = streamData.streams?.[0];
          if (videoStream) {
            dur = parseFloat(videoStream.duration || '0');
            // Try nb_frames / fps
            if (dur <= 0 && videoStream.nb_frames && videoStream.avg_frame_rate) {
              const frames = parseInt(videoStream.nb_frames);
              const fpsParts = videoStream.avg_frame_rate.split('/');
              const fps = parseInt(fpsParts[0]) / (parseInt(fpsParts[1]) || 1);
              if (frames > 0 && fps > 0) dur = frames / fps;
            }
          }
        } catch {}
      }

      const res = { duration: dur, formatted: formatTime(dur) };
      torrentDurationCache.set(cacheKey, { data: res, expires: Date.now() + 24 * 3600 * 1000 });
      return res;
    } catch (err: any) {
      console.warn('FFprobe error:', err.message);
      return { duration: 0, formatted: '0:00' };
    }
  });

  function formatTime(seconds: number): string {
    if (!seconds || !isFinite(seconds)) return '0:00';
    const s = Math.floor(seconds);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    if (h > 0) return `${h}:${m.toString().padStart(2, '0')}:${sec.toString().padStart(2, '0')}`;
    return `${m}:${sec.toString().padStart(2, '0')}`;
  }

  // Clean up stale HLS session directories older than 2 hours on startup
  try {
    const tmpDirs = [getHlsTmpBase(), os.tmpdir()];
    const now = Date.now();
    for (const tmpDir of tmpDirs) {
      if (existsSync(tmpDir)) {
        const entries = readdirSync(tmpDir);
        for (const entry of entries) {
          if (entry.startsWith('hls-')) {
            const fullPath = join(tmpDir, entry);
            try {
              const stat = statSync(fullPath);
              if (now - stat.mtimeMs > 2 * 60 * 60 * 1000) {
                rmSync(fullPath, { recursive: true, force: true });
              }
            } catch {}
          }
        }
      }
    }
  } catch {}

  // Track active FFmpeg sessions
  interface FfmpegSession {
    pid: number;
    hlsDir: string;
    streamKey: string;
    torrentHash?: string;
    paused: boolean;
    lastRequestedSeg: number;
    lastSegRequestTime: number;
    playbackSeconds: number;
    lastPlayheadUpdate: number;
    lastActivity: number;
    timer?: NodeJS.Timeout;
  }

  const activeSessions = new Map<string, FfmpegSession>();
  const activeSubtitles = new Map<string, { pid: number }>();
  const probedVideoCodecs = new Map<string, string>();

  function pauseFfmpeg(sess: FfmpegSession) {
    if (!sess.paused && sess.pid && process.platform !== 'win32') {
      try {
        process.kill(sess.pid, 'SIGSTOP');
        sess.paused = true;
      } catch (err: any) {
        console.error(`[FFmpeg] Pause error pid=${sess.pid}:`, err.message);
      }
    }
  }

  function resumeFfmpeg(sess: FfmpegSession) {
    if (sess.paused && sess.pid && process.platform !== 'win32') {
      try {
        process.kill(sess.pid, 'SIGCONT');
        sess.paused = false;
      } catch (err: any) {
        console.error(`[FFmpeg] Resume error pid=${sess.pid}:`, err.message);
      }
    }
  }

  function checkThrottle(sess: FfmpegSession) {
    try {
      if (!existsSync(sess.hlsDir)) return;
      const files = readdirSync(sess.hlsDir) as string[];
      let maxSeg = -1;
      for (const f of files) {
        if (f.startsWith('seg-') && f.endsWith('.ts')) {
          const num = parseInt(f.slice(4, -3), 10);
          if (!isNaN(num) && num > maxSeg) {
            maxSeg = num;
          }
        }
      }

      if (maxSeg < 0) return;

      const now = Date.now();
      const deltaSec = Math.min(2, Math.max(0, (now - (sess.lastPlayheadUpdate || now)) / 1000));
      sess.lastPlayheadUpdate = now;

      // Detection of TV/client pause: only trigger if client hasn't requested any segment in > 45 seconds
      // AND has not touched playlist/player in > 20 seconds
      // AND we have segments on disk ready for the player to download
      const isClientActive = (now - (sess.lastActivity || 0) < 20000);
      const isTvPaused = !isClientActive &&
                         sess.lastRequestedSeg >= 0 &&
                         maxSeg > sess.lastRequestedSeg &&
                         (now - sess.lastSegRequestTime > 45000);

      if (!isTvPaused) {
        sess.playbackSeconds += deltaSec;
      }

      const effectivePlaySec = Math.max(0, sess.playbackSeconds - 2);
      const playedSeg = Math.floor(effectivePlaySec / 3);

      // Buffer ahead of current playback position
      const currentPos = Math.max(playedSeg, sess.lastRequestedSeg);
      const ahead = maxSeg - currentPos;

      // Adaptive throttling:
      // - PAUSE if TV is paused OR if buffer is >= 35 segments (105s) ahead of playhead
      // - RESUME if TV is active AND buffer drops to <= 18 segments (54s) ahead
      if (isTvPaused || ahead >= 35) {
        pauseFfmpeg(sess);
      } else if (ahead <= 18) {
        resumeFfmpeg(sess);
      }

      // Rolling window rotation: clean up segments that are > 60 segments (180s) behind playhead
      // to keep disk usage microscopic (< 100MB per movie) while allowing plenty of local scrubbing.
      const minKeepSeg = Math.max(0, currentPos - 60);
      if (minKeepSeg > 0) {
        for (const f of files) {
          if (f.startsWith('seg-') && f.endsWith('.ts')) {
            const num = parseInt(f.slice(4, -3), 10);
            if (!isNaN(num) && num < minKeepSeg) {
              try { unlinkSync(join(sess.hlsDir, f)); } catch {}
            }
          }
        }
      }
    } catch (err: any) {
      console.error('[FFmpeg] checkThrottle error:', err.message);
    }
  }

  async function retireSession(sessionId: string) {
    const sess = activeSessions.get(sessionId);
    if (!sess) return;
    if (sess.timer) clearInterval(sess.timer);
    if (sess.paused && process.platform !== 'win32') {
      try { process.kill(sess.pid, 'SIGCONT'); } catch {}
    }
    try {
      if (process.platform === 'win32') {
        try { execSync(`taskkill /F /T /PID ${sess.pid}`, { stdio: 'ignore' }); } catch {
          try { process.kill(sess.pid); } catch {}
        }
      } else {
        process.kill(sess.pid, 'SIGKILL');
      }
    } catch {}
    activeSessions.delete(sessionId);

    // Promptly drop torrent stream in TorrServer if no other session uses it, releasing all RAM cache
    if (sess.torrentHash) {
      const isTorrentStillInUse = Array.from(activeSessions.values()).some(s => s.torrentHash === sess.torrentHash);
      if (!isTorrentStillInUse) {
        try {
          const torrUrl = await getActiveTorrServerUrl();
          await fetch(`${torrUrl}/torrents`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'drop', hash: sess.torrentHash }),
            signal: AbortSignal.timeout(2000),
          });
          console.log(`[TorrServer] Dropped inactive torrent ${sess.torrentHash} to free RAM`);
        } catch (e: any) {
          console.warn('[TorrServer] Drop torrent error:', e.message);
        }
      }
    }

    // Graceful delayed directory removal:
    // Keep directory on disk for 25 seconds so any in-flight segment or playlist requests
    // from the TV get served cleanly without 404 / connection reset!
    setTimeout(() => {
      try {
        rmSync(sess.hlsDir, { recursive: true, force: true });
      } catch {}
    }, 25000);
  }

  function cleanupSession(sessionId: string) {
    retireSession(sessionId);
  }

  const handleHls = async (req: any, reply: any) => {
    const { link, index, audio, start, vcodec } = req.query as { link?: string; index?: string; audio?: string; start?: string; vcodec?: string };

    if (!link) {
      return reply.code(400).send({ error: 'link parameter required' });
    }

    if (!isFfmpegAvailable()) {
      return reply.redirect(`/api/torrents/proxy?link=${encodeURIComponent(link)}&index=${index || 0}`);
    }

    const audioIndex = parseInt(audio || '0', 10) || 0;
    const seekTime = parseFloat(start || '0') || 0;
    const paramFilename = (req.params?.filename || '').toLowerCase();
    const LEGACY_CONTAINER_EXTS = ['.avi', '.divx', '.wmv', '.asf', '.vob', '.flv', '.rmvb', '.rm', '.mpg', '.mpeg', '.m2v', '.ogv'];
    const isLegacyRequested = LEGACY_CONTAINER_EXTS.some(ext => paramFilename.endsWith(ext));
    let isVideoTranscode = vcodec === 'h264' || isLegacyRequested;

    const torrUrl = await getActiveTorrServerUrl();
    const streamUrl = `${torrUrl}/stream?link=${encodeURIComponent(link)}&index=${index || 0}&play`;

    // If transcode not explicitly requested, check if target file container or codec requires transcode
    if (!isVideoTranscode && link) {
      try {
        const statRes = await fetch(`${torrUrl}/stream?link=${encodeURIComponent(link)}&index=-1&stat`, {
          signal: AbortSignal.timeout(1000),
        });
        if (statRes.ok) {
          const statData = (await statRes.json()) as any;
          const targetFile = statData.file_stats?.find((f: any) => String(f.id) === String(index || 0));
          const targetPath = (targetFile?.path || '').toLowerCase();
          if (LEGACY_CONTAINER_EXTS.some(ext => targetPath.endsWith(ext))) {
            isVideoTranscode = true;
          }
        }
      } catch {}

      // If still not transcoding, check if video stream has an incompatible codec (e.g. MKV with DivX/XviD, VC-1, MPEG-2)
      if (!isVideoTranscode) {
        const probeKey = `${link}-${index || 0}`;
        let codec = probedVideoCodecs.get(probeKey);
        if (!codec) {
          try {
            const { stdout: probeOut } = await execFileAsync(
              'ffprobe',
              ['-v', 'quiet', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name', '-of', 'default=noprint_wrappers=1:nokey=1', streamUrl],
              { timeout: 2500 }
            );
            codec = probeOut.trim().toLowerCase();
            if (codec) {
              setBoundedMap(probedVideoCodecs, probeKey, codec, 500);
            }
          } catch {}
        }
        const INCOMPATIBLE_VIDEO_CODECS = ['mpeg4', 'msmpeg4', 'msmpeg4v3', 'vc1', 'wmv3', 'mpeg2video', 'theora'];
        if (codec && INCOMPATIBLE_VIDEO_CODECS.includes(codec)) {
          console.log(`[FFmpeg] Incompatible video codec detected: ${codec}, enabling H.264 transcode`);
          isVideoTranscode = true;
        }
      }
    }
    const { createHash } = await import('crypto');
    // Include audio index, seek time, and vcodec in session ID for isolation
    const sessionId = createHash('sha256').update(`${link}-${index}-a${audioIndex}-s${seekTime}-v${isVideoTranscode ? 'h264' : 'copy'}`).digest('hex').slice(0, 32);
    const hlsDir = getHlsDir(sessionId);

    const { mkdirSync, existsSync, readFileSync } = await import('fs');
    const { join } = await import('path');
    const playlistPath = join(hlsDir, 'playlist.m3u8');

    // Build absolute URL prefix for segments so Tizen/AVPlay/WebKit never fail on relative paths
    const host = req.headers.host || '127.0.0.1:3500';
    const proto = req.headers['x-forwarded-proto'] || 'http';
    const segBase = `${proto}://${host}/api/torrents/hls-seg?session=${sessionId}&id=`;

    // Check if session is already active
    const existingSession = activeSessions.get(sessionId);
    if (existingSession && existsSync(playlistPath)) {
      existingSession.lastActivity = Date.now();
      // If client is actively requesting playlist and FFmpeg was throttled, wake it up immediately!
      if (existingSession.paused) {
        resumeFfmpeg(existingSession);
      } else {
        checkThrottle(existingSession);
      }
      let manifest = readFileSync(playlistPath, 'utf-8');
      // Validate manifest is proper M3U8 before serving
      if (manifest.includes('#EXTM3U') && manifest.includes('#EXTINF')) {
        manifest = manifest.replace(/seg-(\d+)\.ts/g, `${segBase}$1`);
        reply.header('Content-Type', 'application/vnd.apple.mpegurl');
        reply.header('Access-Control-Allow-Origin', '*');
        reply.header('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
        reply.header('Access-Control-Allow-Headers', '*');
        reply.header('Cache-Control', 'no-cache, no-store, must-revalidate');
        return reply.send(manifest);
      }
      // Manifest exists but not valid yet — fall through to wait
    }

    const streamKey = `${link}-${index || 0}`;
    const hashMatch = link.match(/xt=urn:btih:([a-zA-Z0-9]+)/i);
    const torrentHash = hashMatch ? hashMatch[1].toLowerCase() : undefined;

    if (!existingSession) {
      const nowTime = Date.now();
      // Clean up any other active transcoding sessions for the same torrent file (prevent multiple concurrent transcoders)
      // or sessions that have been idle for > 30 seconds
      for (const [sId, sess] of activeSessions.entries()) {
        if (sess.streamKey === streamKey && sId !== sessionId) {
          retireSession(sId);
        } else if (nowTime - sess.lastActivity > 30000) {
          console.log(`[FFmpeg] Retiring idle session ${sId} on new stream request`);
          retireSession(sId);
        }
      }

      // Clean old HLS directory for fresh start
      if (existsSync(hlsDir)) {
        const { rmSync } = await import('fs');
        try { rmSync(hlsDir, { recursive: true, force: true }); } catch {}
      }

      if (!existsSync(hlsDir)) {
        mkdirSync(hlsDir, { recursive: true });
      }

      // Start FFmpeg with selected audio track and video transcode if required
      // Uses -hls_list_size 0 (VOD playlist, no deleted segments) to prevent jumping/twitching
      const { spawn } = await import('child_process');
      const ffmpegArgs = [
        '-threads', '0',
        '-reconnect', '1',
        '-reconnect_streamed', '1',
        '-reconnect_delay_max', '5',
        '-probesize', '1000000',
        '-analyzeduration', '1000000',
      ];
      // Input seek: use -noaccurate_seek for instant keyframe-aligned seek with zero audio delay
      if (seekTime > 0) {
        ffmpegArgs.push('-noaccurate_seek', '-ss', String(Math.floor(seekTime)));
      }
      ffmpegArgs.push('-i', streamUrl);
      ffmpegArgs.push(
        '-map', '0:v:0',
        '-map', `0:a:${audioIndex}`,
      );

      if (isVideoTranscode) {
        // Samsung Tizen TVs (2018+) dropped MPEG-4 Part 2/XviD hardware decoders.
        // If Intel QuickSync (VA-API) hardware is available, use hardware encoder (1-2% CPU).
        // Otherwise, fallback to ultrafast libx264 limited to 1 thread to protect CPU.
        if (isVaapiAvailable()) {
          ffmpegArgs.push(
            '-vaapi_device', '/dev/dri/renderD128',
            '-vf', 'format=nv12,hwupload',
            '-c:v', 'h264_vaapi',
            '-qp', '24',
          );
        } else {
          ffmpegArgs.push(
            '-threads', '1',
            '-c:v', 'libx264',
            '-preset', 'ultrafast',
            '-tune', 'zerolatency',
            '-crf', '22',
            '-pix_fmt', 'yuv420p',
          );
        }
      } else {
        ffmpegArgs.push('-c:v', 'copy');
      }

      ffmpegArgs.push(
        '-c:a', 'aac',
        '-b:a', '192k',
        '-ac', '2',
        '-avoid_negative_ts', 'make_zero',
        '-g', '50',
        '-keyint_min', '25',
        '-force_key_frames', 'expr:gte(t,n_forced*3)',
        '-f', 'hls',
        '-hls_time', '3',
        '-hls_list_size', '0',
        '-hls_playlist_type', 'event',
        '-hls_segment_type', 'mpegts',
        '-hls_flags', 'temp_file',
        '-hls_segment_filename', join(hlsDir, 'seg-%d.ts'),
        '-y',
        playlistPath,
      );
      const ffmpeg = spawn('ffmpeg', ffmpegArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
      let ffmpegClosed = false;
      try {
        if (ffmpeg.pid && typeof os.setPriority === 'function') {
          os.setPriority(ffmpeg.pid, 15);
        }
      } catch {}

      const now = Date.now();
      const sess: FfmpegSession = {
        pid: ffmpeg.pid!,
        hlsDir,
        streamKey,
        torrentHash,
        paused: false,
        lastRequestedSeg: -1,
        lastSegRequestTime: now,
        playbackSeconds: 0,
        lastPlayheadUpdate: now,
        lastActivity: now,
      };
      activeSessions.set(sessionId, sess);

      // Inactivity & throttling loop: checks every 1000ms
      sess.timer = setInterval(() => {
        if (Date.now() - sess.lastActivity > 60000) {
          console.log(`[FFmpeg] Session ${sessionId} timed out after 60s inactivity`);
          cleanupSession(sessionId);
          return;
        }
        checkThrottle(sess);
      }, 1000);

      ffmpeg.on('error', (err) => {
        console.error(`[FFmpeg] Session ${sessionId} spawn error:`, err.message);
        cleanupSession(sessionId);
      });
      ffmpeg.on('close', (code, signal) => {
        ffmpegClosed = true;
        console.log(`[FFmpeg] Session ${sessionId} closed: code=${code}, signal=${signal}`);
        if (sess.timer) clearInterval(sess.timer);
        activeSessions.delete(sessionId);
      });
      ffmpeg.stderr?.on('data', (chunk: Buffer) => {
        const msg = chunk.toString().trim();
        if (msg.includes('Error') || msg.includes('error') || msg.includes('Invalid') || msg.includes('failed')) {
          console.error(`[FFmpeg] ${sessionId}: ${msg.substring(0, 200)}`);
        }
      });
    }

    // Wait for playlist
    const waitForPlaylist = () => new Promise<void>((resolve) => {
      let attempts = 0;
      const check = () => {
        if (existsSync(playlistPath)) {
          const content = readFileSync(playlistPath, 'utf-8');
          if (content.includes('.ts')) {
            resolve();
            return;
          }
        }
        if (activeSessions.get(sessionId)?.paused === undefined && !existsSync(playlistPath)) {
          // If session was closed or failed before producing manifest, resolve immediately
          const s = activeSessions.get(sessionId);
          if (!s && attempts > 5) {
            resolve();
            return;
          }
        }
        if (attempts++ < 300) {
          setTimeout(check, 100);
        } else {
          resolve();
        }
      };
      check();
    });

    await waitForPlaylist();

    if (existsSync(playlistPath)) {
      let manifest = readFileSync(playlistPath, 'utf-8');
      if (!manifest.includes('#EXTM3U')) {
        reply.code(503).send({ error: 'Manifest not ready' });
        return;
      }
      manifest = manifest.replace(/seg-(\d+)\.ts/g, `${segBase}$1`);

      reply.header('Content-Type', 'application/vnd.apple.mpegurl');
      reply.header('Access-Control-Allow-Origin', '*');
      reply.header('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
      reply.header('Access-Control-Allow-Headers', '*');
      reply.header('Cache-Control', 'no-cache, no-store, must-revalidate');
      return reply.send(manifest);
    }

    reply.code(500);
    return { error: 'FFmpeg failed to generate manifest' };
  };

  app.route({ method: ['GET', 'HEAD'], url: '/api/torrents/hls', handler: handleHls });
  app.route({ method: ['GET', 'HEAD'], url: '/api/torrents/hls/stream.m3u8', handler: handleHls });
  app.route({ method: ['GET', 'HEAD'], url: '/api/torrents/hls/:filename', handler: handleHls });

  // Explicit stop endpoint to instantly free FFmpeg and TorrServer RAM when client leaves player
  app.post('/api/torrents/hls/stop', async (req, reply) => {
    let body: any = {};
    try {
      body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || req.query || {});
    } catch {
      body = req.query || {};
    }
    const { session, hash, link } = body;
    let targetHash = hash;
    if (!targetHash && link) {
      const m = String(link).match(/xt=urn:btih:([a-zA-Z0-9]+)/i);
      if (m) targetHash = m[1].toLowerCase();
    }
    if (session && activeSessions.has(session)) {
      console.log(`[FFmpeg] Explicit stop requested for session ${session}`);
      await retireSession(session);
    }
    if (targetHash) {
      const h = targetHash.toLowerCase();
      for (const [sId, sess] of activeSessions.entries()) {
        if (sess.torrentHash === h) {
          console.log(`[FFmpeg] Explicit stop: retiring session ${sId} for torrent ${h}`);
          await retireSession(sId);
        }
      }
      try {
        const torrUrl = await getActiveTorrServerUrl();
        await fetch(`${torrUrl}/torrents`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'drop', hash: h }),
          signal: AbortSignal.timeout(2000),
        });
        console.log(`[TorrServer] Explicit drop executed for torrent ${h}`);
      } catch {}
    }
    return { ok: true };
  });

  // Serve pre-extracted subtitles from HLS session
  app.get('/api/torrents/hls-subs', async (req, reply) => {
    const { session } = req.query as { session?: string };

    if (!session) {
      return reply.code(400).send({ error: 'session required' });
    }

    const { readFileSync, existsSync } = await import('fs');
    const subtitlePath = join(getHlsDir(session), 'subs.vtt');

    if (!existsSync(subtitlePath)) {
      reply.code(404);
      return { error: 'Subtitles not found' };
    }

    reply.header('Content-Type', 'text/vtt');
    reply.header('Access-Control-Allow-Origin', '*');
    reply.header('Cache-Control', 'public, max-age=3600');
    return reply.send(readFileSync(subtitlePath, 'utf-8'));
  });

  // Serve subtitle file from TorrServer (external subtitle files)
  app.get('/api/torrents/subtitle-file', async (req, reply) => {
    const { link, index } = req.query as { link?: string; index?: string };

    if (!link || !index) {
      return reply.code(400).send({ error: 'link and index required' });
    }

    try {
      const url = `${TORRSERVER_URL}/stream?link=${encodeURIComponent(link)}&index=${index}&play`;
      const res = await fetch(url, {
        signal: AbortSignal.timeout(30000),
      });

      if (!res.ok) {
        return reply.code(res.status).send({ error: 'TorrServer stream error' });
      }

      const content = await res.text();

      // Detect format and convert to WebVTT if needed
      let vtt = content;
      const lower = content.toLowerCase().trim();

      if (lower.startsWith('webvtt')) {
        // Already WebVTT
        vtt = content;
      } else if (lower.includes('-->') && !lower.startsWith('webvtt')) {
        // Looks like SRT - convert to WebVTT
        vtt = 'WEBVTT\n\n' + content
          .replace(/\r\n/g, '\n')
          .replace(/\r/g, '\n')
          // Remove SRT sequence numbers (lines that are just digits)
          .replace(/^\d+\s*$/gm, '')
          // Fix SRT timestamp format (comma → dot)
          .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
      }

      reply.header('Content-Type', 'text/vtt');
      reply.header('Access-Control-Allow-Origin', '*');
      reply.header('Cache-Control', 'public, max-age=3600');
      return reply.send(vtt);
    } catch (err: any) {
      console.error('Subtitle file error:', err.message);
      return reply.code(500).send({ error: err.message });
    }
  });

  // Extract subtitles from torrent
  app.get('/api/torrents/subtitles', async (req, reply) => {
    const { link, index } = req.query as { link?: string; index?: string };

    if (!link) {
      return reply.code(400).send({ error: 'link required' });
    }

    try {
      const idx = safeTorrentIndex(index);
      const streamUrl = `${TORRSERVER_URL}/stream?link=${encodeURIComponent(link)}&index=${idx}&play`;

      // Probe for subtitle tracks
      let subtitles: Array<{ id: number; lang: string; label: string }> = [];
      try {
        const { stdout: probe } = await execFileAsync(
          'ffprobe',
          ['-v', 'quiet', '-print_format', 'json', '-show_streams', streamUrl],
          { timeout: 30000, maxBuffer: 1024 * 1024 }
        );
        const streams = JSON.parse(probe).streams || [];
        subtitles = streams
          .filter((s: any) => s.codec_type === 'subtitle')
          .map((s: any, i: number) => ({
            id: i, // Use sequential index for FFmpeg -map 0:s:i
            lang: s.tags?.language || 'und',
            label: s.tags?.language || `Subtitle ${i + 1}`,
          }));
      } catch (probeErr: any) {
        console.error('FFprobe subtitle error:', probeErr.message);
      }

      return { subtitles };
    } catch (err: any) {
      console.error('Subtitle probe error:', err.message);
      return reply.code(500).send({ error: err.message });
    }
  });

  // Serve extracted subtitle as WebVTT (with caching)
  const subtitleCache = new Map<string, { data: string; expires: number }>();

  // Helper: shift VTT timestamps by offset in seconds so seeked extraction outputs absolute timestamps
  function shiftVttTimestamps(vtt: string, offsetSec: number): string {
    if (!offsetSec || offsetSec <= 0) return vtt;
    function fmtTime(sec: number): string {
      const s = Math.max(0, sec);
      const h = Math.floor(s / 3600);
      const m = Math.floor((s % 3600) / 60);
      const rem = (s % 60).toFixed(3);
      const [ss, ms] = rem.split('.');
      const pad = (n: number, len = 2) => String(n).padStart(len, '0');
      return `${pad(h)}:${pad(m)}:${pad(parseInt(ss, 10))}.${ms || '000'}`;
    }
    function parseTime(str: string): number {
      const parts = str.trim().replace(',', '.').split(':');
      if (parts.length === 3) return parseFloat(parts[0]) * 3600 + parseFloat(parts[1]) * 60 + parseFloat(parts[2]);
      if (parts.length === 2) return parseFloat(parts[0]) * 60 + parseFloat(parts[1]);
      return parseFloat(parts[0]) || 0;
    }
    return vtt.replace(/((?:\d{1,2}:)?\d{2}:\d{2}[\.,]\d{3})\s*-->\s*((?:\d{1,2}:)?\d{2}:\d{2}[\.,]\d{3})/g, (_match, startStr, endStr) => {
      const s = parseTime(startStr) + offsetSec;
      const e = parseTime(endStr) + offsetSec;
      return `${fmtTime(s)} --> ${fmtTime(e)}`;
    });
  }

  app.get('/api/torrents/subtitle/:trackId', async (req, reply) => {
    const { trackId } = req.params as { trackId: string };
    const { link, index, time } = req.query as { link?: string; index?: string; time?: string };

    if (!link) {
      return reply.code(400).send({ error: 'link required' });
    }

    const seekSec = time ? Math.max(0, Math.floor(parseFloat(time))) : 0;
    const windowBucket = Math.floor(seekSec / 60) * 60;
    const cacheKey = `${link}-${index}-${trackId}-w${windowBucket}`;
    const cached = subtitleCache.get(cacheKey);
    if (cached && cached.expires > Date.now()) {
      reply.header('Content-Type', 'text/vtt; charset=utf-8');
      reply.header('Access-Control-Allow-Origin', '*');
      return reply.send(cached.data);
    }

    try {
      const torrUrl = await getActiveTorrServerUrl();
      const streamUrl = `${torrUrl}/stream?link=${encodeURIComponent(link)}&index=${index || 0}&play`;
      const { spawn: spawnSub } = await import('child_process');

      // Extract subtitle as WebVTT using spawn with -copyts for 100% accurate absolute movie timestamps
      const vtt = await new Promise<string>((resolve) => {
        const chunks: Buffer[] = [];
        let resolved = false;

        const subArgs = [
          '-threads', '0',
          '-probesize', '1000000',
          '-analyzeduration', '1000000',
          '-reconnect', '1',
          '-reconnect_streamed', '1',
          '-reconnect_delay_max', '5',
        ];
        if (seekSec > 0) {
          subArgs.push('-ss', String(seekSec), '-copyts');
        }
        subArgs.push(
          '-i', streamUrl,
          '-vn', '-an',
          '-map', `0:s:${safeTorrentIndex(String(trackId))}`,
          '-c:s', 'webvtt',
        );
        if (seekSec > 0) {
          subArgs.push('-to', String(seekSec + 120));
        } else {
          subArgs.push('-t', '120');
        }
        subArgs.push(
          '-f', 'webvtt',
          'pipe:1',
        );

        console.log('[Subtitle] Starting extraction:', subArgs.join(' '));
        const ffmpeg = spawnSub('ffmpeg', subArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
        const stderrChunks: Buffer[] = [];
        let idleTimer: NodeJS.Timeout | null = null;

        const killProc = () => {
          if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
          try { ffmpeg.kill('SIGTERM'); } catch {}
          setTimeout(() => {
            try { ffmpeg.kill('SIGKILL'); } catch {}
          }, 200);
        };

        req.raw.on('close', killProc);

        const finish = (resultText?: string) => {
          if (resolved) return;
          resolved = true;
          if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
          clearTimeout(timeoutId);
          killProc();
          const out = resultText ?? Buffer.concat(chunks).toString('utf-8');
          if (out && out.includes('WEBVTT')) {
            resolve(out);
          } else {
            resolve('WEBVTT\n\n');
          }
        };

        ffmpeg.stdout.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
          // If cues have already arrived and stdout goes silent for 1.5s, finish early to return data instantly
          if (idleTimer) clearTimeout(idleTimer);
          const currentText = Buffer.concat(chunks).toString('utf-8');
          if (currentText.includes('-->') && currentText.length > 300) {
            idleTimer = setTimeout(() => {
              finish();
            }, 1500);
          }
        });
        ffmpeg.stderr.on('data', (d: Buffer) => {
          stderrChunks.push(d);
        });

        ffmpeg.on('close', (code) => {
          console.log('[Subtitle] FFmpeg closed code:', code, 'chunks:', chunks.length);
          finish();
        });

        ffmpeg.on('error', (err) => {
          console.error('[Subtitle] FFmpeg spawn error:', err);
          finish();
        });

        // 25-second timeout: allow sufficient time for TorrServer to fetch uncached torrent pieces from peers
        const timeoutId = setTimeout(() => {
          console.warn('[Subtitle] Extraction timeout reached, returning received chunks:', chunks.length);
          finish();
        }, 25000);
      });

      // Cache for 1 hour only if valid cues were returned
      if (vtt && vtt.includes('-->') && vtt.length > 50) {
        subtitleCache.set(cacheKey, { data: vtt, expires: Date.now() + 3600000 });
      }

      reply.header('Content-Type', 'text/vtt; charset=utf-8');
      reply.header('Access-Control-Allow-Origin', '*');
      return reply.send(vtt);
    } catch (err: any) {
      console.error('Subtitle extract error:', err.message);
      reply.header('Content-Type', 'text/vtt; charset=utf-8');
      reply.header('Access-Control-Allow-Origin', '*');
      return reply.send('WEBVTT\n\n');
    }
  });

  // Seek endpoint — restarts FFmpeg from a specific position via unified throttled /api/torrents/hls
  app.get('/api/torrents/hls-seek', async (req, reply) => {
    const { link, index, time, audio } = req.query as { link?: string; index?: string; time?: string; audio?: string };

    if (!link || !time) {
      return reply.code(400).send({ error: 'link and time required' });
    }

    const seekTime = Math.floor(parseFloat(time) || 0);
    const audioIdx = audio || '0';
    return reply.redirect(`/api/torrents/hls?link=${encodeURIComponent(link)}&index=${index || 0}&start=${seekTime}&audio=${audioIdx}`);
  });

  // Serve HLS segments (supports subdirectories for multi-audio)
  const handleHlsSeg = async (req: any, reply: any) => {
    const { session, id, dir } = req.query as { session?: string; id?: string; dir?: string };

    if (!session || !id) {
      return reply.code(400).send({ error: 'session and id required' });
    }

    const { readFileSync, existsSync, statSync } = await import('fs');

    // Support subdirectories: video/, audio-0/, audio-1/, etc.
    const segPath = dir
      ? join(getHlsDir(session), dir, `seg-${id}.ts`)
      : join(getHlsDir(session), `seg-${id}.ts`);

    const sess = activeSessions.get(session);
    if (sess) {
      const segNum = parseInt(id, 10);
      if (!isNaN(segNum)) {
        sess.lastRequestedSeg = Math.max(sess.lastRequestedSeg, segNum);
      }
      sess.lastSegRequestTime = Date.now();
      sess.lastActivity = Date.now();
      // If segment isn't on disk yet, wake up FFmpeg right away
      if (!existsSync(segPath)) {
        resumeFfmpeg(sess);
      } else {
        checkThrottle(sess);
      }
    }

    // Wait for segment to be available
    const waitForFile = () => new Promise<boolean>((resolve) => {
      let attempts = 0;
      const check = () => {
        if (existsSync(segPath)) resolve(true);
        else if (attempts++ > 200) resolve(false);
        else setTimeout(check, 100);
      };
      check();
    });

    const ready = await waitForFile();
    if (!ready) {
      reply.code(404);
      return { error: 'Segment not found' };
    }

    if (sess) {
      checkThrottle(sess);
    }

    try {
      if (!existsSync(segPath)) {
        return reply.code(404).send({ error: 'Segment not found' });
      }
      const data = readFileSync(segPath);
      reply.header('Content-Type', 'video/mp2t');
      reply.header('Access-Control-Allow-Origin', '*');
      reply.header('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
      reply.header('Access-Control-Allow-Headers', '*');
      reply.header('Cache-Control', 'public, max-age=86400, immutable');
      reply.header('Content-Length', data.length);

      if (req.method === 'HEAD') {
        return reply.send();
      }

      return reply.send(data);
    } catch {
      return reply.code(404).send({ error: 'Segment not found' });
    }
  };

  app.route({ method: ['GET', 'HEAD'], url: '/api/torrents/hls-seg', handler: handleHlsSeg });

  // Get TorrServer status
  app.get('/api/torrents/torrserver/status', async () => {
    try {
      const torrUrl = await getActiveTorrServerUrl();
      const res = await fetch(`${torrUrl}/echo`, { signal: AbortSignal.timeout(2000) });
      const version = await res.text();
      return { online: true, version, url: torrUrl };
    } catch {
      return { online: false, url: config.torrserver.url };
    }
  });

  // Proxy TorrServer /torrents API (for buffer polling from TV/browser)
  app.post('/api/torrents/torrserver/list', async () => {
    try {
      const torrUrl = await getActiveTorrServerUrl();
      const res = await fetch(`${torrUrl}/torrents`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'list' }),
        signal: AbortSignal.timeout(3000),
      });
      return await res.json();
    } catch {
      return [];
    }
  });

  // Get JacRed status
  app.get('/api/torrents/jacred/status', async () => {
    try {
      const res = await fetch(`${jacredUrl}/api/v1.0/conf`, {
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) {
        return { online: true, url: jacredUrl };
      }
      return { online: false, url: jacredUrl };
    } catch {
      return { online: false, url: jacredUrl };
    }
  });

  // Update JacRed URL
  app.post('/api/torrents/jacred/config', async (req) => {
    const { url } = req.body as { url?: string };
    if (url) {
      jacredUrl = url;
      console.log(`JacRed URL updated to: ${jacredUrl}`);
    }
    return { url: jacredUrl };
  });

  // Get JacRed config
  app.get('/api/torrents/jacred/config', async () => {
    return { url: jacredUrl };
  });

  // Periodic background cleanup of orphaned TorrServer working torrents to prevent memory accumulation
  setInterval(async () => {
    try {
      const torrUrl = await getActiveTorrServerUrl();
      const res = await fetch(`${torrUrl}/torrents`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'list' }),
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) return;
      const list = (await res.json()) as Array<{ hash: string; stat: number; title?: string }>;
      if (!Array.isArray(list)) return;

      const now = Date.now();
      const activeHlsHashes = new Set(
        Array.from(activeSessions.values())
          .map(s => s.torrentHash?.toLowerCase())
          .filter(Boolean)
      );

      for (const t of list) {
        // stat 2 is "Torrent working" (holds RAM cache)
        if (t.stat === 2 && t.hash) {
          const h = t.hash.toLowerCase();
          const isHlsActive = activeHlsHashes.has(h);
          const isProxyActive = activeProxyTorrents.has(h) && (now - (activeProxyTorrents.get(h) || 0) < 30000);

          if (!isHlsActive && !isProxyActive) {
            console.log(`[TorrServer] Auto-dropping idle working torrent ${t.hash} (${t.title || ''}) to free RAM cache`);
            await fetch(`${torrUrl}/torrents`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ action: 'drop', hash: t.hash }),
              signal: AbortSignal.timeout(2000),
            }).catch(() => {});
          }
        }
      }
    } catch {}
  }, 45000);
}
