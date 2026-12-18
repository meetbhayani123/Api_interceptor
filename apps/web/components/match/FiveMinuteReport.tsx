"use client";

import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { Spinner } from '@/components/ui/Spinner';

interface ReportRow {
  time: string;
  minutesFromStart: number;
  teamA: { odds: number[]; pricing: number[] };
  teamB: { odds: number[]; pricing: number[] };
  teamA_PL: number;
  teamB_PL: number;
  addedTeamA_PL: number;
  addedTeamB_PL: number;
}

interface FiveMinuteReportProps {
  matchId: string;
  teamA: string;
  teamB: string;
}

const REFRESH_INTERVAL_MS = 5 * 60_000;

export function FiveMinuteReport({ matchId, teamA, teamB }: FiveMinuteReportProps) {
  const [rows, setRows] = useState<ReportRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchReport = useCallback(async () => {
    try {
      const report = await api.getFiveMinuteReport(matchId);
      setRows(report.items);
      setError(null);
    } catch (err: any) {
      setError(err?.message || 'Could not load the five-minute report.');
    } finally {
      setLoading(false);
    }
  }, [matchId]);

  useEffect(() => {
    fetchReport();
    const timer = setInterval(fetchReport, REFRESH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [fetchReport]);

  const amount = (value: number, places: number) => {
    const rounded = Number(value.toFixed(places));
    const normalized = Object.is(rounded, -0) ? 0 : rounded;
    return `${normalized > 0 ? '+' : ''}${normalized.toFixed(places)}`;
  };
  const odds = (value?: number) => Number.isFinite(value) ? value!.toFixed(2) : '—';
  const time = (value: string) => new Date(value).toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

  if (loading) {
    return <div className="flex justify-center py-16"><Spinner size="lg" /></div>;
  }

  return (
    <section className="bg-surface/40 border border-subtle/50 rounded-2xl mb-8 overflow-hidden">
      <header className="flex items-center justify-between gap-3 flex-wrap px-4 sm:px-6 py-4 border-b border-subtle/40">
        <div>
          <h2 className="text-base sm:text-lg font-bold text-slate-100">Five-Minute Report</h2>
          <p className="text-xs text-slate-500 mt-1">Odds and book totals sampled every five minutes</p>
        </div>
        <span className="text-xs font-mono text-slate-400 tabular-nums">
          {rows.length.toLocaleString()} entries
        </span>
      </header>

      {error && (
        <div role="alert" className="m-4 p-3 rounded-xl bg-danger/10 border border-danger/30 text-rose-200 text-sm flex items-center justify-between gap-3">
          <span>{error}</span>
          <button
            type="button"
            onClick={fetchReport}
            className="shrink-0 px-3 py-1.5 rounded-lg bg-danger/20 text-xs font-semibold"
          >
            Retry
          </button>
        </div>
      )}

      {!rows.length ? (
        !error && <p className="text-sm text-slate-500 text-center py-16 px-4">No frames captured yet.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[1050px] text-xs tabular-nums border-collapse">
            <thead className="sticky top-0 z-10 bg-surface-raised">
              <tr className="text-[11px] uppercase tracking-wide text-slate-400 border-b border-subtle/50">
                <th className="text-left font-semibold py-3 px-3">Time</th>
                <th className="text-right font-semibold py-3 px-2">Min</th>
                <th className="text-right font-semibold py-3 px-2 text-back">{teamA} back</th>
                <th className="text-right font-semibold py-3 px-2 text-lay">{teamA} lay</th>
                <th className="text-right font-semibold py-3 px-2 text-back">{teamB} back</th>
                <th className="text-right font-semibold py-3 px-2 text-lay">{teamB} lay</th>
                <th className="text-left font-semibold py-3 px-2">Favourite</th>
                <th className="text-right font-semibold py-3 px-2">{teamA} wins (Cr)</th>
                <th className="text-right font-semibold py-3 px-2">{teamB} wins (Cr)</th>
                <th className="text-right font-semibold py-3 px-2">Added {teamA} (L)</th>
                <th className="text-right font-semibold py-3 px-3">Added {teamB} (L)</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row, index) => {
                const backA = row.teamA.odds?.[0];
                const backB = row.teamB.odds?.[0];
                const favourite = Number.isFinite(backA) && Number.isFinite(backB)
                  ? backA! <= backB! ? `${teamA} (${backA!.toFixed(2)})` : `${teamB} (${backB!.toFixed(2)})`
                  : '—';
                return (
                  <tr key={`${row.time}-${index}`} className="border-b border-subtle/20 hover:bg-surface-raised/40">
                    <td className="py-2 px-3 text-slate-300 whitespace-nowrap">{time(row.time)}</td>
                    <td className="py-2 px-2 text-right text-slate-500">
                      {row.minutesFromStart >= 0 ? `+${row.minutesFromStart}` : row.minutesFromStart}
                    </td>
                    <td className="py-2 px-2 text-right text-back">{odds(backA)}</td>
                    <td className="py-2 px-2 text-right text-lay">{odds(row.teamA.odds?.[1])}</td>
                    <td className="py-2 px-2 text-right text-back">{odds(backB)}</td>
                    <td className="py-2 px-2 text-right text-lay">{odds(row.teamB.odds?.[1])}</td>
                    <td className="py-2 px-2 text-slate-300">{favourite}</td>
                    <td className={`py-2 px-2 text-right ${row.teamA_PL >= 0 ? 'text-profit' : 'text-loss'}`}>
                      {amount(row.teamA_PL / 10_000_000, 2)}
                    </td>
                    <td className={`py-2 px-2 text-right ${row.teamB_PL >= 0 ? 'text-profit' : 'text-loss'}`}>
                      {amount(row.teamB_PL / 10_000_000, 2)}
                    </td>
                    <td className={`py-2 px-2 text-right ${row.addedTeamA_PL >= 0 ? 'text-profit' : 'text-loss'}`}>
                      {amount(row.addedTeamA_PL / 100_000, 1)}
                    </td>
                    <td className={`py-2 px-3 text-right ${row.addedTeamB_PL >= 0 ? 'text-profit' : 'text-loss'}`}>
                      {amount(row.addedTeamB_PL / 100_000, 1)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
