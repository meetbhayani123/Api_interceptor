export const API_BASE = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';

/**
 * Centralized API client. All fetch calls go through here.
 */
async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { 'Content-Type': 'application/json', ...options?.headers },
    ...options,
  });

  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `Request failed: ${res.status}`);
  return data as T;
}

// ─── 11xplay Client-Side Fetch Helpers ───

/**
 * Fetch event details directly from 11xplay API using the browser.
 *
 * WHY client-side? Cloudflare WAF blocks ALL datacenter IPs (Vercel, Render,
 * AWS, GCP, etc.). The only way to reliably reach 11xplay is from a
 * residential IP — i.e. the user's browser.
 */
async function fetchEventFromBrowser(eventId: string) {
  const response = await fetch(
    `https://api.11xplay.pink/api/guest/event/${eventId}`,
    {
      method: 'POST',
      headers: {
        'accept': 'application/json, text/plain, */*',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: '',
    }
  );

  if (!response.ok) {
    const text = await response.text();
    const isWaf = text.includes('Cloudflare') || text.includes('cloudflare');
    throw new Error(
      isWaf
        ? `Cloudflare blocked the request (${response.status}). Try refreshing.`
        : `11xplay API returned ${response.status}: ${text.substring(0, 200)}`
    );
  }

  return response.json();
}

/**
 * Extract team names, marketId, and match name from 11xplay event payload.
 */
function extractEventData(eventId: string, payload: any) {
  const eventData = payload.data?.event || payload.event || payload;

  const runners =
    eventData?.match_odds?.runners ||
    payload.data?.event?.match_odds?.runners ||
    payload.match_odds?.runners ||
    [];

  let team1 = runners.length > 0 ? runners[0].name : 'Unknown Team A';
  let team2 = runners.length > 1 ? runners[1].name : 'Unknown Team B';

  if (team1 === 'Unknown Team A' && team2 === 'Unknown Team B') {
    const matchName =
      eventData?.event?.name ||
      payload.data?.event?.event?.name ||
      payload.name ||
      payload.event?.name ||
      '';
    if (matchName.includes(' v ')) {
      const parts = matchName.split(' v ');
      team1 = parts[0]?.trim();
      team2 = parts[1]?.trim();
    } else if (matchName.includes(' vs ')) {
      const parts = matchName.split(' vs ');
      team1 = parts[0]?.trim();
      team2 = parts[1]?.trim();
    } else if (matchName) {
      team1 = matchName;
    }
  }

  const marketId =
    eventData?.match_odds?.market_id ||
    payload.data?.event?.match_odds?.market_id ||
    payload.match_odds?.market_id;
  const name =
    eventData?.event?.name ||
    payload.data?.event?.event?.name ||
    payload.name ||
    `${team1} vs ${team2}`;

  // Extract the game start time (open_date) from the API response
  const startTime =
    eventData?.event?.open_date ||
    eventData?.match_odds?.market_start_time ||
    payload.data?.event?.event?.open_date ||
    payload.data?.event?.match_odds?.market_start_time ||
    null;

  if (!marketId) {
    throw new Error(`market_id not found in event ${eventId}`);
  }

  return { eventId, team1, team2, marketId, name, startTime };
}

// ─── Match Endpoints ───

export const api = {
  /** List all matches */
  getMatches: () => request<any[]>('/api/matches'),

  /**
   * Import matches by fetching event data from the BROWSER (client-side),
   * then saving the extracted details to the Render backend.
   *
   * Flow:
   *   1. Browser → api.11xplay.pink  (user's residential IP — not blocked)
   *   2. Browser → Render /api/match/import-details  (just saves to MongoDB)
   */
  importMatches: async (eventIds: string) => {
    const ids = eventIds
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    if (ids.length === 0) {
      throw new Error('No valid event IDs provided');
    }

    const imported: any[] = [];
    const errors: Array<{ id: string; message: string }> = [];

    for (const eventId of ids) {
      try {
        // Step 1: Browser fetches event data directly from 11xplay
        const payload = await fetchEventFromBrowser(eventId);

        // Step 2: Extract teams + marketId
        const details = extractEventData(eventId, payload);

        // Step 3: Save to backend (no external API call — just MongoDB write)
        const saved = await request<any>('/api/match/import-details', {
          method: 'POST',
          body: JSON.stringify(details),
        });

        imported.push(saved.match);
      } catch (err: any) {
        errors.push({
          id: eventId,
          message: err.message || 'Failed to import',
        });
      }
    }

    return {
      message: `Finished importing. Success: ${imported.length}, Failed: ${errors.length}`,
      matches: imported,
      errors: errors.length > 0 ? errors : undefined,
    };
  },

  /** Get single match with snapshots + book */
  getMatch: (id: string) => request<any>(`/api/match/${id}`),

  /**
   * Captured frames of a live match, newest first. Cursor-paged: pass the
   * previous response's `nextCursor` as `before` to get the next-older batch.
   * `from`/`to` (ISO times) narrow it to a capture-time window.
   */
  getMatchFrames: (
    id: string,
    params: { before?: number | null; limit?: number; from?: string; to?: string } = {}
  ) => {
    const query = new URLSearchParams();
    if (params.before != null) query.set('before', String(params.before));
    if (params.limit) query.set('limit', String(params.limit));
    if (params.from) query.set('from', params.from);
    if (params.to) query.set('to', params.to);
    const qs = query.toString();
    return request<{
      items: any[];
      nextCursor: number | null;
      hasMore: boolean;
      /** First page only: frames in the requested window (or the whole match). */
      total?: number;
      /** First page only: when the match's first and last frames were captured. */
      bounds?: { first: string | null; last: string | null };
    }>(`/api/match/${id}/frames${qs ? `?${qs}` : ''}`);
  },

  /** Five-minute odds and cumulative book history */
  getFiveMinuteReport: (id: string) =>
    request<{ items: Array<{
      time: string;
      minutesFromStart: number;
      teamA: { odds: number[]; pricing: number[] };
      teamB: { odds: number[]; pricing: number[] };
      teamA_PL: number;
      teamB_PL: number;
      addedTeamA_PL: number;
      addedTeamB_PL: number;
    }> }>(`/api/match/${id}/five-minute-report`),

  /** Delete a match (password required) */
  deleteMatch: (id: string, password: string) =>
    request<any>(`/api/match/${id}`, {
      method: 'DELETE',
      body: JSON.stringify({ password }),
    }),

  /** Start polling for a match */
  startPolling: (id: string) =>
    request<any>(`/api/match/${id}/start-polling`, { method: 'POST' }),

  /** Stop polling for a match */
  stopPolling: (id: string) =>
    request<any>(`/api/match/${id}/stop-polling`, { method: 'POST' }),

  /** Check polling status */
  getPollingStatus: (id: string) =>
    request<{ isPolling: boolean }>(`/api/match/${id}/polling-status`),

  /** Save the match's current book as a permanent, timestamped record */
  saveBook: (id: string) =>
    request<any>(`/api/match/${id}/save-book`, { method: 'POST' }),

  /** Matches that have at least one saved book, newest save first */
  getSavedBookMatches: (params: { search?: string; page?: number; limit?: number } = {}) => {
    const query = new URLSearchParams();
    if (params.search) query.set('search', params.search);
    if (params.page) query.set('page', String(params.page));
    if (params.limit) query.set('limit', String(params.limit));
    const qs = query.toString();
    return request<any>(`/api/saved-books${qs ? `?${qs}` : ''}`);
  },

  /** Every saved book for one match, newest first */
  getSavedBooksForMatch: (matchId: string, params: { page?: number; limit?: number } = {}) => {
    const query = new URLSearchParams();
    if (params.page) query.set('page', String(params.page));
    if (params.limit) query.set('limit', String(params.limit));
    const qs = query.toString();
    return request<any>(`/api/saved-books/${matchId}${qs ? `?${qs}` : ''}`);
  },

  /** Archived (deleted) matches, newest first */
  getArchives: (params: { search?: string; page?: number; limit?: number } = {}) => {
    const query = new URLSearchParams();
    if (params.search) query.set('search', params.search);
    if (params.page) query.set('page', String(params.page));
    if (params.limit) query.set('limit', String(params.limit));
    const qs = query.toString();
    return request<any>(`/api/archives${qs ? `?${qs}` : ''}`);
  },

  /** One archived match */
  getArchive: (id: string) => request<any>(`/api/archives/${id}`),

  /** Delete an archive and its frames. No password — the UI confirms. */
  deleteArchive: (id: string) =>
    request<any>(`/api/archives/${id}`, { method: 'DELETE' }),

  /** Captured frames of an archived match, oldest first */
  getArchiveFrames: (id: string, params: { page?: number; limit?: number } = {}) => {
    const query = new URLSearchParams();
    if (params.page) query.set('page', String(params.page));
    if (params.limit) query.set('limit', String(params.limit));
    const qs = query.toString();
    return request<any>(`/api/archives/${id}/frames${qs ? `?${qs}` : ''}`);
  },

  /** Which page of the frame table holds a given moment */
  locateArchiveFrame: (id: string, at: string, limit: number) =>
    request<any>(`/api/archives/${id}/locate?at=${encodeURIComponent(at)}&limit=${limit}`),

  /**
   * Direct URL for the JSON export. Used as a plain link so the browser
   * handles the download; the file can be large and need not pass through JS.
   */
  archiveDownloadUrl: (id: string) => `${API_BASE}/api/archives/${id}/download`,

  /** Lock book */
  lockBook: (id: string, currentOdds: any) =>
    request<any>(`/api/match/${id}/lock`, {
      method: 'POST',
      body: JSON.stringify({ currentOdds }),
    }),
};
