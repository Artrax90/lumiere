import fs from 'fs';
import path from 'path';
import type { FastifyInstance } from 'fastify';
import type { TmdbProvider } from '../services/metadata/tmdb.js';
import type { Lang } from '../services/tmdb-client.js';
import { requireAuth, type AuthenticatedRequest } from '../middleware/auth.js';

const LOGS_DIR = path.resolve(process.cwd(), 'logs');
const TV_LOG_FILE = path.join(LOGS_DIR, 'tv.log');
const MAX_TV_LOG_BYTES = 5 * 1024 * 1024; // 5 MB

function sanitizeLogText(input: any, maxLen = 2000): string {
  return String(input ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\x1b\[[0-9;]*m/g, '')
    .slice(0, maxLen);
}

interface TvLogBody {
  level?: string;
  category?: string;
  message?: string;
  details?: any;
  time?: string;
}

export function tvRoutes(app: FastifyInstance, provider: TmdbProvider) {
  // Remote TV error and debug logging
  app.post('/api/tv/log', async (req, reply) => {
    try {
      if (!fs.existsSync(LOGS_DIR)) {
        fs.mkdirSync(LOGS_DIR, { recursive: true });
      }

      const body = (req.body || {}) as TvLogBody;
      const now = sanitizeLogText(body.time || new Date().toISOString(), 64);
      const level = sanitizeLogText((body.level || 'error').toUpperCase(), 16);
      const category = body.category ? `[${sanitizeLogText(body.category, 64)}]` : '[client]';
      const msg = sanitizeLogText(body.message || 'No message', 2000);
      let detailsStr = '';
      if (body.details) {
        detailsStr = sanitizeLogText(
          typeof body.details === 'object' ? JSON.stringify(body.details) : String(body.details),
          4000
        );
      }

      // Rotate if file exceeds max size
      try {
        if (fs.existsSync(TV_LOG_FILE) && fs.statSync(TV_LOG_FILE).size > MAX_TV_LOG_BYTES) {
          fs.renameSync(TV_LOG_FILE, `${TV_LOG_FILE}.old`);
        }
      } catch { }

      const logLine = `[${now}] [${level}] ${category} ${msg}${detailsStr ? ' | ' + detailsStr : ''}\n`;
      await fs.promises.appendFile(TV_LOG_FILE, logLine, 'utf8');

      // Also print in server terminal with color
      if (level === 'ERROR') {
        console.error(`\x1b[31m[TV-LOG ${now}]\x1b[0m ${category} ${msg}`, detailsStr ? `\x1b[90m${detailsStr}\x1b[0m` : '');
      } else if (level === 'WARN') {
        console.warn(`\x1b[33m[TV-LOG ${now}]\x1b[0m ${category} ${msg}`, detailsStr ? `\x1b[90m${detailsStr}\x1b[0m` : '');
      } else {
        console.log(`\x1b[36m[TV-LOG ${now}]\x1b[0m ${category} ${msg}`, detailsStr ? `\x1b[90m${detailsStr}\x1b[0m` : '');
      }

      return { ok: true };
    } catch (e: any) {
      return reply.status(500).send({ error: e.message });
    }
  });

  app.get('/api/tv/logs', { preHandler: [requireAuth] }, async (req: AuthenticatedRequest, reply) => {
    if (req.user?.role !== 'admin') {
      return reply.status(403).send({ error: 'Admin only' });
    }
    try {
      if (!fs.existsSync(TV_LOG_FILE)) {
        return { count: 0, lines: [] };
      }
      const stat = fs.statSync(TV_LOG_FILE);
      const readSize = Math.min(stat.size, 256 * 1024);
      const fd = fs.openSync(TV_LOG_FILE, 'r');
      const buf = Buffer.alloc(readSize);
      fs.readSync(fd, buf, 0, readSize, Math.max(0, stat.size - readSize));
      fs.closeSync(fd);
      const content = buf.toString('utf8');
      const lines = content.trim().split('\n').filter(Boolean);
      const recent = lines.slice(-300);
      return { count: recent.length, total: lines.length, lines: recent };
    } catch (e: any) {
      return reply.status(500).send({ error: e.message });
    }
  });

  app.delete('/api/tv/logs', { preHandler: [requireAuth] }, async (req: AuthenticatedRequest, reply) => {
    if (req.user?.role !== 'admin') {
      return reply.status(403).send({ error: 'Admin only' });
    }
    try {
      if (fs.existsSync(TV_LOG_FILE)) {
        fs.unlinkSync(TV_LOG_FILE);
      }
      return { ok: true, cleared: true };
    } catch (e: any) {
      return { ok: false, error: e.message };
    }
  });

  app.get('/api/tv/trending', async (req) => {
    const { timeWindow, lang } = req.query as { timeWindow?: string; lang?: Lang };
    const results = await provider.trending('tv', (timeWindow as any) || 'day', lang);
    return { results };
  });

  app.get('/api/tv/popular', async (req) => {
    const { page, lang } = req.query as { page?: string; lang?: Lang };
    return provider.popular('tv', page ? parseInt(page) : 1, lang);
  });

  app.get('/api/tv/top_rated', async (req) => {
    const { page, lang } = req.query as { page?: string; lang?: Lang };
    return provider.topRated('tv', page ? parseInt(page) : 1, lang);
  });

  app.get('/api/tv/netflix', async (req) => {
    const { page, lang, period } = req.query as { page?: string; lang?: Lang; period?: 'week' | 'all_time' };
    return provider.netflixTv(page ? parseInt(page) : 1, lang, period);
  });

  const getGenreTv = async (req: any) => {
    const { genreId } = req.params as { genreId: string };
    const { page, lang } = req.query as { page?: string; lang?: Lang };
    return provider.discoverGenre('tv', parseInt(genreId), page ? parseInt(page) : 1, lang);
  };
  app.get('/api/tv/genre/:genreId', getGenreTv);
  app.get('/api/catalog/genre/tv/:genreId', getGenreTv);

  app.get('/api/tv/discover', async (req) => {
    const { genre, year, page, sortBy, lang } = req.query as {
      genre?: string;
      year?: string;
      page?: string;
      sortBy?: string;
      lang?: Lang;
    };
    return provider.discover('tv', {
      genreId: genre ? parseInt(genre, 10) : undefined,
      year: year ? parseInt(year, 10) : undefined,
      page: page ? parseInt(page, 10) : 1,
      sortBy,
      lang,
    });
  });

  app.get('/api/tv/:id', async (req) => {
    const { id } = req.params as { id: string };
    const { lang } = req.query as { lang?: Lang };
    return provider.details(parseInt(id), 'tv', lang);
  });

  app.get('/api/tv/:id/recommendations', async (req) => {
    const { id } = req.params as { id: string };
    const { lang } = req.query as { lang?: Lang };
    const results = await provider.recommendations(parseInt(id), 'tv', lang);
    return { results };
  });

  app.get('/api/tv/:id/trailer', async (req) => {
    const { id } = req.params as { id: string };
    const { lang } = req.query as { lang?: Lang };
    const trailer = await provider.trailer(parseInt(id), 'tv', lang);
    return { trailer };
  });

  app.get('/api/tv/:id/similar', async (req) => {
    const { id } = req.params as { id: string };
    const { lang } = req.query as { lang?: Lang };
    const results = await provider.similar(parseInt(id), 'tv', lang);
    return { results };
  });

  app.get('/api/tv/:id/season/:seasonNumber', async (req) => {
    const { id, seasonNumber } = req.params as { id: string; seasonNumber: string };
    const { lang } = req.query as { lang?: Lang };
    try {
      const episodes = await provider.seasonDetails(parseInt(id), parseInt(seasonNumber), lang);
      return { episodes: episodes || [] };
    } catch {
      return { episodes: [] };
    }
  });
}
