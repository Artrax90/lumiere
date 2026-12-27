import { isTV } from '@/hooks/usePlatform';

const SERVER_URL_KEY = 'lumiere_server_url';
export const DEFAULT_SERVER_URL = '';

// Auto-sanitize legacy dead addresses from localStorage on load
if (typeof window !== 'undefined') {
  try {
    ['lumiere_server_url', 'lumiere_server', 'lumiere_tv_server'].forEach(key => {
      const v = localStorage.getItem(key);
      if (v && (v.indexOf('192.168.1.77') !== -1 || /:3000\/?$/.test(v))) {
        localStorage.removeItem(key);
      }
    });
  } catch(e) {}
}

export function getServerUrl(): string {
  // If loaded in a web browser over HTTP(S), always use current origin so web requests never fail due to stale localStorage IP
  if (typeof window !== 'undefined' && window.location.protocol.startsWith('http') && window.location.origin && window.location.origin !== 'null') {
    if (window.location.hostname !== 'localhost' && window.location.hostname !== '127.0.0.1') {
      return window.location.origin;
    }
  }

  const stored = localStorage.getItem(SERVER_URL_KEY);
  if (stored && stored !== 'null' && stored !== 'undefined' && !stored.startsWith('file:') && !stored.startsWith('wgt-')) {
    if (stored.indexOf('192.168.1.77') !== -1) {
      try { localStorage.removeItem(SERVER_URL_KEY); } catch(e) {}
    } else {
      return stored.replace(/\/+$/, '');
    }
  }
  // Web fallback: use current origin if loaded over HTTP(S) and not a local file
  if (typeof window !== 'undefined' && window.location.protocol.startsWith('http')) {
    if (window.location.hostname !== 'localhost' && window.location.hostname !== '127.0.0.1') {
      return window.location.origin;
    }
  }
  const injected = typeof window !== 'undefined' ? (window as any).__DEFAULT_SERVER_URL__ : undefined;
  if (injected && typeof injected === 'string' && !injected.startsWith('file:') && !injected.startsWith('wgt-')) {
    return injected.replace(/\/+$/, '');
  }
  return DEFAULT_SERVER_URL;
}

export function setServerUrl(url: string) {
  let clean = url.trim().replace(/\/+$/, '');
  // Strip doubled/nested protocols like "http://https://" or "https://http://"
  while (/^https?:\/\/(https?:\/\/)/i.test(clean)) {
    clean = clean.replace(/^https?:\/\//i, '');
  }
  if (!/^https?:\/\//i.test(clean)) {
    const isIp = /^(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?$/.test(clean);
    clean = isIp ? `http://${clean}` : `https://${clean}`;
  }
  localStorage.setItem(SERVER_URL_KEY, clean);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('lumiere-server-changed', { detail: clean }));
  }
}

export function clearServerUrl() {
  localStorage.removeItem(SERVER_URL_KEY);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('lumiere-server-changed', { detail: null }));
  }
}

export function hasServerUrl(): boolean {
  const stored = localStorage.getItem(SERVER_URL_KEY);
  return Boolean(
    stored &&
    stored !== 'null' &&
    stored !== 'undefined' &&
    !stored.startsWith('file:') &&
    !stored.startsWith('wgt-') &&
    stored.trim() !== ''
  );
}

export async function checkServerHealth(url?: string): Promise<boolean> {
  const target = (url || getServerUrl()).replace(/\/+$/, '');
  try {
    const res = await fetch(`${target}/api/health`, { signal: AbortSignal.timeout(3500) });
    if (!res.ok) return false;
    const data = await res.json();
    return data.status === 'ok';
  } catch {
    return false;
  }
}

let refreshPromise: Promise<boolean> | null = null;

async function tryRefreshToken(): Promise<boolean> {
  if (refreshPromise) return refreshPromise;
  refreshPromise = (async () => {
    // Try refresh token
    const refreshToken = localStorage.getItem('lumiere_refresh');
    if (refreshToken) {
      try {
        const base = getServerUrl();
        const res = await fetch(`${base}/api/auth/refresh`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken }),
        });
        if (res.ok) {
          const data = await res.json();
          localStorage.setItem('lumiere_access', data.accessToken);
          localStorage.setItem('lumiere_refresh', data.refreshToken);
          return true;
        }
      } catch {}
    }

    return false;
  })();

  try {
    return await refreshPromise;
  } finally {
    refreshPromise = null;
  }
}

export async function serverFetch(path: string, init?: RequestInit): Promise<Response> {
  const base = getServerUrl();
  const isAbsolute = /^https?:\/\//i.test(path);
  const url = isAbsolute ? path : `${base}${path}`;

  let isSameBackend = !isAbsolute;
  if (isAbsolute) {
    try {
      const targetOrigin = new URL(url).origin;
      const baseOrigin = base ? new URL(base).origin : (typeof window !== 'undefined' ? window.location.origin : '');
      isSameBackend = Boolean(baseOrigin && targetOrigin === baseOrigin);
    } catch {
      isSameBackend = false;
    }
  }

  const token = localStorage.getItem('lumiere_access');
  const headers = new Headers(init?.headers);
  if (token && isSameBackend && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  if (isTV() && isSameBackend) {
    headers.set('x-lumiere-tv', '1');
    headers.set('x-lumiere-client', 'tv');
  }
  if (init?.body && !headers.has('Content-Type') && typeof init.body === 'string') {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(url, { ...init, headers });

  // If 401 and request had auth header, try to refresh token and retry once
  if (res.status === 401 && headers.has('Authorization')) {
    const refreshed = await tryRefreshToken();
    if (refreshed) {
      const newToken = localStorage.getItem('lumiere_access');
      if (newToken) {
        headers.set('Authorization', `Bearer ${newToken}`);
        return fetch(url, { ...init, headers });
      }
    }
  }

  return res;
}

// Make relative URLs absolute using the server URL
export function serverUrl(path: string): string {
  if (!path) return '';
  const base = getServerUrl();

  // Already a proxy URL
  if (path.includes('/api/image')) {
    if (path.startsWith('http://') || path.startsWith('https://')) return path;
    return `${base}${path.startsWith('/') ? path : '/' + path}`;
  }

  // TMDB or external poster domains that should be proxied through our server to bypass ISP/RKN blocking
  if (path.includes('image.tmdb.org') || path.includes('themoviedb.org') || path.includes('kinopoisk') || path.includes('yandex.net')) {
    return `${base}/api/image?url=${encodeURIComponent(path)}`;
  }

  // Direct TMDB relative path: "/t/p/..." or "/<hash>.jpg"
  if (path.startsWith('/') && !path.startsWith('/api/') && !path.startsWith('/assets') && !path.startsWith('/icon') && !path.startsWith('/favicon')) {
    const tmdbPath = path.startsWith('/t/p/') ? path : `/t/p/w500${path}`;
    return `${base}/api/image?url=${encodeURIComponent(`https://image.tmdb.org${tmdbPath}`)}`;
  }

  if (path.startsWith('http') || path.startsWith('data:')) return path;
  return `${base}${path}`;
}
