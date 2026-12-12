"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { toTimeInput, resolveTimeInRange } from '@/lib/format';
import { Spinner } from '@/components/ui/Spinner';

/** Frames fetched per request. Small enough to stay quick, big enough to fill a tall screen. */
const BATCH_SIZE = 50;

/** Start loading the next batch this far before the user reaches the bottom. */
const PREFETCH_MARGIN = '400px';

/** The time filter shows this many minutes either side of the chosen moment. */
const WINDOW_MINUTES = 30;

interface Frame {
  _id?: string;
  sequenceId: number;
  capturedAt: string | Date;
  teamA: { odds: number[]; pricing: number[] };
  teamB: { odds: number[]; pricing: number[] };
}

interface FrameHistoryProps {
  matchId: string;
  teamA: string;
  teamB: string;
  totalFrames: number;
  /** Newest frame the page has seen over the socket; prepended when it is new. */
  latestFrame?: Frame | null;
}

/**
 * Every captured frame of the match, newest first, loaded in batches as the
 * user scrolls.
 *
 * Paging is by cursor (frame number), not page number: frames keep arriving at
 * the top while the match is live, so offset-based pages would shift under the
 * reader and repeat or skip rows. Each batch asks for "frames older than the
 * last one I have", which stays correct however many new frames land.
 *
 * A time picker narrows the list to WINDOW_MINUTES either side of a chosen
 * moment; scrolling then pages through just that window.
 */
export function FrameHistory({ matchId, teamA, teamB, totalFrames, latestFrame }: FrameHistoryProps) {
  const [frames, setFrames] = useState<Frame[]>([]);
  const [cursor, setCursor] = useState<number | null>(null);
  const [hasMore, setHasMore] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** Centre of the time filter (ISO), or null for every frame. */
  const [at, setAt] = useState<string | null>(null);
  /** Frames matching the current filter, from the first page of each load. */
  const [listTotal, setListTotal] = useState<number | null>(null);
  /** When the match's first and last frames were captured — bounds for the picker. */
  const [bounds, setBounds] = useState<{ first: string | null; last: string | null } | null>(null);

  const range = useMemo(() => {
    if (!at) return null;
    const centre = new Date(at).getTime();
    const half = WINDOW_MINUTES * 60 * 1000;
    return { from: new Date(centre - half).toISOString(), to: new Date(centre + half).toISOString() };
  }, [at]);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  // State updates are async, so a ref is what actually stops two overlapping
  // requests when the sentinel fires twice in quick succession.
  const inFlight = useRef(false);
  // Bumped on every fresh load, so a slow response for the previous filter
  // cannot land in the list after the user has picked a new time.
  const generation = useRef(0);
  // Newest frame number in the list, so a live frame is added exactly once.
  const newestSeq = useRef(0);

  /** `reset` starts the list over (first load or a new filter); otherwise appends the next-older batch. */
  const fetchBatch = useCallback(async (reset: boolean) => {
    if (!reset && (inFlight.current || !hasMore)) return;
    const gen = reset ? ++generation.current : generation.current;

    inFlight.current = true;
    setLoading(true);
    setError(null);
    if (reset) {
      newestSeq.current = 0;
      setFrames([]);
      setCursor(null);
      setHasMore(true);
      setLoaded(false);
      scrollRef.current?.scrollTo({ top: 0 });
    }

    try {
      const data = await api.getMatchFrames(matchId, {
        before: reset ? null : cursor,
        limit: BATCH_SIZE,
        from: range?.from,
        to: range?.to,
      });
      if (gen !== generation.current) return;

      if (reset) newestSeq.current = data.items[0]?.sequenceId ?? 0;
      setFrames((prev) => {
        // A live frame may have been prepended while this was in flight.
        const seen = new Set(prev.map((f) => f.sequenceId));
        return [...prev, ...data.items.filter((f: Frame) => !seen.has(f.sequenceId))];
      });
      setCursor(data.nextCursor);
      setHasMore(data.hasMore);
      if (typeof data.total === 'number') setListTotal(data.total);
      if (data.bounds) setBounds(data.bounds);
      setLoaded(true);
    } catch (err: any) {
      if (gen === generation.current) setError(err?.message || 'Could not load frames.');
    } finally {
      if (gen === generation.current) {
        inFlight.current = false;
        setLoading(false);
      }
    }
  }, [matchId, cursor, hasMore, range]);

  const loadMore = useCallback(() => fetchBatch(false), [fetchBatch]);

  // First batch, and again whenever the time filter changes.
  useEffect(() => {
    fetchBatch(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [matchId, range]);

  // Load the next batch as the bottom of the list nears view. Paused while a
  // request has failed, so a dead connection does not retry in a tight loop —
  // the Retry button resumes it.
  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || !loaded || !hasMore || error) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) loadMore();
      },
      { root: scrollRef.current, rootMargin: `0px 0px ${PREFETCH_MARGIN} 0px` }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [loaded, hasMore, error, loadMore]);

  // Live frames go on top — when filtering, only those inside the window.
  // Waits for the first batch, so the newest frame is never shown twice or
  // ahead of an empty list.
  useEffect(() => {
    if (!loaded || !latestFrame || typeof latestFrame.sequenceId !== 'number') return;
    if (range) {
      const t = new Date(latestFrame.capturedAt).getTime();
      if (t < new Date(range.from).getTime() || t > new Date(range.to).getTime()) return;
    }
    if (latestFrame.sequenceId <= newestSeq.current) return;
    newestSeq.current = latestFrame.sequenceId;
    setFrames((prev) => [latestFrame, ...prev]);
    setListTotal((n) => (n == null ? n : n + 1));
  }, [loaded, latestFrame, range]);

  const scrollToTop = () => scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });

  const total = range
    ? Math.max(listTotal ?? 0, frames.length)
    : Math.max(totalFrames, listTotal ?? 0, frames[0]?.sequenceId ?? 0);

  // A live match keeps capturing, so the newest frame seen may be past the
  // last bound reported when the tab opened.
  const lastCapturedAt = [bounds?.last, latestFrame?.capturedAt]
    .filter(Boolean)
    .map((t) => new Date(t as string).toISOString())
    .sort()
    .pop() ?? null;

  const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString('en-IN', { timeStyle: 'medium' });

  return (
    <section className="bg-surface/40 border border-subtle/50 rounded-2xl mb-8 overflow-hidden">
      <header className="flex items-center justify-between gap-3 flex-wrap px-4 sm:px-6 py-4 border-b border-subtle/40">
        <h2 className="text-base sm:text-lg font-bold text-slate-100 flex items-center gap-2">
          <svg className="w-5 h-5 text-accent" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
          </svg>
          Frame History
        </h2>
        <span className="text-xs sm:text-sm font-mono text-slate-400 tabular-nums">
          {frames.length.toLocaleString()} of {total.toLocaleString()} loaded
        </span>
      </header>

      <div className="px-4 sm:px-6 py-4 border-b border-subtle/40 flex flex-col gap-2">
        <WindowPicker
          value={at}
          firstFrameAt={bounds?.first ?? null}
          lastFrameAt={lastCapturedAt}
          busy={loading && !loaded}
          onApply={setAt}
          onClear={() => setAt(null)}
        />
        {range && (
          <p className="text-xs text-accent/90 tabular-nums">
            Showing {fmtTime(range.from)} – {fmtTime(range.to)}
            <span className="text-slate-500"> ({WINDOW_MINUTES} min either side of {fmtTime(at!)})</span>
          </p>
        )}
      </div>

      {!loaded && loading ? (
        <div className="flex justify-center py-16"><Spinner size="lg" /></div>
      ) : loaded && frames.length === 0 ? (
        <p className="text-sm text-slate-500 text-center py-16 px-4">
          {range
            ? 'No frames were captured in this window. Try another time, or clear the filter.'
            : 'No frames captured yet. They appear here as polling records them.'}
        </p>
      ) : (
        // Its own scroll box, so the column headers can stay pinned while
        // scrolling in both directions.
        <div ref={scrollRef} className="relative max-h-[70vh] overflow-auto">
          <table className="w-full min-w-[340px] sm:min-w-[600px] text-xs sm:text-sm tabular-nums border-collapse">
            <thead className="sticky top-0 z-10 bg-surface-raised">
              <tr className="text-[11px] uppercase tracking-wide text-slate-500">
                <th rowSpan={2} className="text-left font-semibold py-2 pl-3 sm:pl-6 pr-2 sm:pr-3 align-bottom">Frame</th>
                <th rowSpan={2} className="hidden sm:table-cell text-left font-semibold py-2 pr-3 align-bottom">Captured</th>
                <th colSpan={2} className="text-center font-semibold pt-2 px-1 sm:px-2 text-slate-300 normal-case tracking-normal truncate max-w-[120px] sm:max-w-[180px]" title={teamA}>
                  {teamA || 'Team A'}
                </th>
                <th colSpan={2} className="text-center font-semibold pt-2 px-1 sm:px-2 pr-3 sm:pr-6 text-slate-300 normal-case tracking-normal truncate max-w-[120px] sm:max-w-[180px]" title={teamB}>
                  {teamB || 'Team B'}
                </th>
              </tr>
              <tr className="text-[11px] uppercase tracking-wide border-b border-subtle/50">
                <th className="text-right font-semibold pb-2 px-1.5 sm:px-2 text-back">Back</th>
                <th className="text-right font-semibold pb-2 px-1.5 sm:px-2 text-lay">Lay</th>
                <th className="text-right font-semibold pb-2 px-1.5 sm:px-2 text-back">Back</th>
                <th className="text-right font-semibold pb-2 px-1.5 sm:px-2 pr-3 sm:pr-6 text-lay">Lay</th>
              </tr>
            </thead>
            <tbody>
              {frames.map((f, i) => (
                <tr
                  key={f._id ?? f.sequenceId}
                  className={`border-b border-subtle/20 hover:bg-surface-raised/40 ${i === 0 && !range ? 'bg-accent/5' : ''}`}
                >
                  <td className="py-2 pl-3 sm:pl-6 pr-2 sm:pr-3 whitespace-nowrap">
                    <span className="font-mono text-accent">#{f.sequenceId}</span>
                    {/* In a filtered window the top row is only the newest of that window. */}
                    {i === 0 && !range && (
                      <span className="ml-2 text-[10px] font-semibold uppercase tracking-wide text-accent/80">Latest</span>
                    )}
                    {/* On phones the time sits under the frame number, so all four odds fit. */}
                    <span className="block sm:hidden text-[11px] text-slate-500">
                      {new Date(f.capturedAt).toLocaleTimeString('en-IN', { timeStyle: 'medium' })}
                    </span>
                  </td>
                  <td className="hidden sm:table-cell py-2 pr-3 text-slate-400 whitespace-nowrap">
                    {new Date(f.capturedAt).toLocaleString('en-IN', { dateStyle: 'short', timeStyle: 'medium' })}
                  </td>
                  <OddsCell odds={f.teamA?.odds?.[0]} price={f.teamA?.pricing?.[0]} tone="back" />
                  <OddsCell odds={f.teamA?.odds?.[1]} price={f.teamA?.pricing?.[1]} tone="lay" />
                  <OddsCell odds={f.teamB?.odds?.[0]} price={f.teamB?.pricing?.[0]} tone="back" />
                  <OddsCell odds={f.teamB?.odds?.[1]} price={f.teamB?.pricing?.[1]} tone="lay" last />
                </tr>
              ))}
            </tbody>
          </table>

          {/* Scroll trigger + status line for the end of the list. */}
          <div ref={sentinelRef} className="flex items-center justify-center gap-3 py-5 text-xs text-slate-500" aria-live="polite">
            {error ? (
              <>
                <span className="text-rose-300">{error}</span>
                <button
                  type="button"
                  onClick={() => loadMore()}
                  className="min-h-[36px] px-3 rounded-lg border border-accent/30 bg-accent/10 text-accent font-semibold hover:bg-accent/20 focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                >
                  Retry
                </button>
              </>
            ) : loading ? (
              <><Spinner size="sm" /> Loading older frames…</>
            ) : hasMore ? (
              <button
                type="button"
                onClick={() => loadMore()}
                className="min-h-[36px] px-3 rounded-lg text-slate-400 hover:text-slate-200 focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
              >
                Load older frames
              </button>
            ) : (
              <>
                <span>
                  {range
                    ? `Start of window — all ${frames.length.toLocaleString()} frames loaded.`
                    : `Start of capture — all ${frames.length.toLocaleString()} frames loaded.`}
                </span>
                {frames.length > BATCH_SIZE && (
                  <button
                    type="button"
                    onClick={scrollToTop}
                    className="min-h-[36px] px-3 rounded-lg text-accent hover:brightness-125 focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                  >
                    Back to top ↑
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

function OddsCell({ odds, price, tone, last }: { odds?: number; price?: number; tone: 'back' | 'lay'; last?: boolean }) {
  return (
    <td className={`py-2 px-1.5 sm:px-2 text-right whitespace-nowrap ${last ? 'pr-3 sm:pr-6' : ''}`}>
      <span className={`block font-bold ${tone === 'back' ? 'text-back' : 'text-lay'}`}>
        {typeof odds === 'number' ? odds.toFixed(2) : '—'}
      </span>
      <span className="block text-[11px] text-slate-500">
        {typeof price === 'number' ? price.toLocaleString() : '—'}
      </span>
    </td>
  );
}

interface WindowPickerProps {
  value: string | null;
  firstFrameAt: string | null;
  lastFrameAt: string | null;
  busy: boolean;
  onApply: (iso: string) => void;
  onClear: () => void;
}

/**
 * Pick a time of day within the match; the list then shows WINDOW_MINUTES
 * either side of it. Time only — the date comes from the match's own capture
 * range, so the user cannot wander outside it.
 */
function WindowPicker({ value, firstFrameAt, lastFrameAt, busy, onApply, onClear }: WindowPickerProps) {
  const [input, setInput] = useState(() => toTimeInput(value));
  const [inputError, setInputError] = useState<string | null>(null);

  useEffect(() => { setInput(toTimeInput(value)); }, [value]);

  const hasRange = Boolean(firstFrameAt && lastFrameAt);
  const fmt = (iso: string | null) =>
    iso ? new Date(iso).toLocaleTimeString('en-IN', { timeStyle: 'medium' }) : '—';

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setInputError(null);
    if (!input) {
      setInputError('Pick a time first.');
      return;
    }
    const iso = resolveTimeInRange(input, firstFrameAt, lastFrameAt);
    if (!iso) {
      setInputError(`Pick a time between ${fmt(firstFrameAt)} and ${fmt(lastFrameAt)}.`);
      return;
    }
    onApply(iso);
  };

  return (
    <form onSubmit={handleSubmit} noValidate className="flex flex-col gap-2">
      <label htmlFor="frame-window-at" className="block text-[11px] font-semibold uppercase tracking-wide text-slate-500">
        Show frames around a time (±{WINDOW_MINUTES} min)
      </label>

      <div className="flex flex-col sm:flex-row sm:items-center gap-2">
        <input
          id="frame-window-at"
          type="time"
          step="1"
          value={input}
          disabled={!hasRange}
          aria-invalid={Boolean(inputError)}
          aria-describedby="frame-window-hint"
          onChange={(e) => { setInput(e.target.value); setInputError(null); }}
          className="flex-1 sm:flex-none sm:w-48 min-w-0 min-h-[48px] px-3 py-2 bg-surface-raised/50 border border-subtle/80 rounded-xl text-white text-sm tabular-nums outline-none focus:ring-2 focus:ring-accent focus:border-accent transition-all [color-scheme:dark] disabled:opacity-50"
        />
        <div className="flex gap-2">
          <button
            type="submit"
            disabled={busy || !hasRange}
            className="flex-1 sm:flex-none min-h-[48px] px-6 rounded-xl border border-accent/30 bg-accent/15 text-accent text-sm font-semibold hover:bg-accent/25 transition-colors focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none disabled:opacity-60"
          >
            Show
          </button>
          {value && (
            <button
              type="button"
              onClick={onClear}
              className="flex-1 sm:flex-none min-h-[48px] px-5 rounded-xl border border-subtle/60 text-slate-300 text-sm font-semibold hover:bg-surface-raised/60 transition-colors focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
            >
              Show all
            </button>
          )}
        </div>
      </div>

      {inputError && <p role="alert" className="text-xs text-rose-300">{inputError}</p>}

      <p id="frame-window-hint" className="text-[11px] text-slate-500 tabular-nums">
        {hasRange
          ? <>Pick a time between {fmt(firstFrameAt)} and {fmt(lastFrameAt)}, when odds were captured.</>
          : 'The time filter becomes available once frames are captured.'}
      </p>
    </form>
  );
}
