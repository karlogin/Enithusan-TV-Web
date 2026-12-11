import type { HomeData, Language, Movie, MovieDetails, User, UserLibrary } from './types';

const API_BASE = import.meta.env.VITE_API_BASE ?? '/api';
// Einthusan's CDN refuses Cloudflare Worker IPs and binds stream tokens to the
// IP that minted them, so streams go through a relay hosted outside Cloudflare
// when one is configured. Both minting and proxying must use the same relay.
const STREAM_API_BASE = import.meta.env.VITE_STREAM_API_BASE || '';
export const HAS_STREAM_RELAY = Boolean(STREAM_API_BASE);
const TOKEN_KEY = 'vadai-auth-token';

function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setAuthToken(token: string | null) {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

async function fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (!headers.has('Content-Type') && init?.body) {
    headers.set('Content-Type', 'application/json');
  }
  const token = getToken();
  if (token) headers.set('Authorization', `Bearer ${token}`);

  const res = await fetch(`${API_BASE}${path}`, { ...init, headers });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    try {
      const body = JSON.parse(text) as { error?: string };
      if (body.error) throw new Error(body.error);
    } catch (e) {
      if (e instanceof Error && e.message !== text) throw e;
    }
    throw new Error(text || `Request failed (${res.status})`);
  }
  return res.json() as Promise<T>;
}

const homeCache = new Map<string, { data: HomeData; ts: number }>();
const HOME_CACHE_TTL_MS = 5 * 60 * 1000;

export function getHome(lang: Language): Promise<HomeData> {
  const cached = homeCache.get(lang);
  if (cached && Date.now() - cached.ts < HOME_CACHE_TTL_MS) {
    return Promise.resolve(cached.data);
  }
  return fetchJson<HomeData>(`/home?lang=${lang}`).then((data) => {
    homeCache.set(lang, { data, ts: Date.now() });
    return data;
  });
}

export function getBrowseMore(lang: Language, year: number, page: number): Promise<Movie[]> {
  return fetchJson<Movie[]>(`/browse-more?lang=${lang}&year=${year}&page=${page}`);
}

export function searchMovies(query: string, lang: Language): Promise<Movie[]> {
  const q = encodeURIComponent(query.trim());
  return fetchJson<Movie[]>(`/search?q=${q}&lang=${lang}`);
}

export function getMovie(id: string, lang: Language): Promise<MovieDetails> {
  return fetchJson<MovieDetails>(`/movie/${id}?lang=${lang}`);
}

type StreamLinks = Pick<MovieDetails, 'mp4Url' | 'hlsUrl' | 'streamQuality' | 'hasUhd'>;

export async function refreshStream(id: string, lang: Language): Promise<StreamLinks> {
  if (!HAS_STREAM_RELAY) {
    return fetchJson<StreamLinks>(`/movie/${id}/stream?lang=${lang}`);
  }
  const res = await fetch(`${STREAM_API_BASE}/movie/${id}/stream?lang=${lang}`);
  const body = (await res.json().catch(() => ({}))) as StreamLinks & { error?: string };
  if (!res.ok) throw new Error(body.error || `Stream relay error ${res.status}`);
  return body;
}

export function proxyStreamUrl(hlsUrl: string): string {
  return `${STREAM_API_BASE || API_BASE}/stream?url=${encodeURIComponent(hlsUrl)}`;
}

export function proxyImageUrl(url: string): string {
  return url ? `${API_BASE}/stream?url=${encodeURIComponent(url)}` : url;
}

export function registerUser(email: string, password: string, name: string) {
  return fetchJson<{ token: string; user: User }>('/auth/register', {
    method: 'POST',
    body: JSON.stringify({ email, password, name }),
  });
}

export function loginUser(email: string, password: string) {
  return fetchJson<{ token: string; user: User }>('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
  });
}

export function logoutUser() {
  return fetchJson<{ ok: boolean }>('/auth/logout', { method: 'POST' });
}

export function getMe() {
  return fetchJson<{ user: User }>('/auth/me');
}

export function forgotPassword(email: string) {
  return fetchJson<{ ok: boolean; message?: string; resetUrl?: string }>('/auth/forgot-password', {
    method: 'POST',
    body: JSON.stringify({ email }),
  });
}

export function resetPassword(token: string, password: string) {
  return fetchJson<{ ok: boolean }>('/auth/reset-password', {
    method: 'POST',
    body: JSON.stringify({ token, password }),
  });
}

export function changePassword(currentPassword: string, newPassword: string) {
  return fetchJson<{ ok: boolean }>('/auth/change-password', {
    method: 'POST',
    body: JSON.stringify({ currentPassword, newPassword }),
  });
}

export function getUserLibrary(profileId = 'default') {
  return fetchJson<UserLibrary>(`/user/library?profileId=${encodeURIComponent(profileId)}`);
}

export function saveUserLibrary(library: UserLibrary, profileId = 'default') {
  return fetchJson<UserLibrary>('/user/library', {
    method: 'PUT',
    body: JSON.stringify({ ...library, profileId }),
  });
}

export function isRateLimitError(message: string) {
  return /rate limit/i.test(message);
}
