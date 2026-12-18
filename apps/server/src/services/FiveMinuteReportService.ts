import { calculateSnapshotBook, addBookResults } from './BookService.js';
import type { IBookResult } from '@repo/types';

const FIVE_MINUTES_MS = 5 * 60_000;

export interface FiveMinuteReportRow {
  time: Date;
  minutesFromStart: number;
  teamA: { odds: number[]; pricing: number[] };
  teamB: { odds: number[]; pricing: number[] };
  teamA_PL: number;
  teamB_PL: number;
  addedTeamA_PL: number;
  addedTeamB_PL: number;
}

interface ReportSnapshot {
  capturedAt: Date;
  teamA: { odds: number[]; pricing: number[] };
  teamB: { odds: number[]; pricing: number[] };
}

/**
 * Sample the latest available odds every five minutes, carrying the cumulative
 * book forward between captured frames.
 */
export function buildFiveMinuteReport(
  snapshots: ReportSnapshot[],
  startTime: Date
): FiveMinuteReportRow[] {
  if (snapshots.length === 0) return [];

  const rows: FiveMinuteReportRow[] = [];
  let cumulative: IBookResult = { teamA_PL: 0, teamB_PL: 0 };
  let previous: ReportSnapshot | undefined;
  let snapshotIndex = 0;
  const firstTime = new Date(snapshots[0].capturedAt).getTime();
  const lastTime = new Date(snapshots[snapshots.length - 1].capturedAt).getTime();

  for (let sampleTime = firstTime; sampleTime <= lastTime; sampleTime += FIVE_MINUTES_MS) {
    while (
      snapshotIndex < snapshots.length &&
      new Date(snapshots[snapshotIndex].capturedAt).getTime() <= sampleTime
    ) {
      const snapshot = snapshots[snapshotIndex];
      cumulative = addBookResults(cumulative, calculateSnapshotBook(snapshot));
      previous = snapshot;
      snapshotIndex += 1;
    }

    if (!previous) continue;

    const priorRow = rows[rows.length - 1];
    rows.push({
      time: new Date(sampleTime),
      minutesFromStart: Math.round((sampleTime - startTime.getTime()) / 60_000),
      teamA: previous.teamA,
      teamB: previous.teamB,
      teamA_PL: cumulative.teamA_PL,
      teamB_PL: cumulative.teamB_PL,
      addedTeamA_PL: cumulative.teamA_PL - (priorRow?.teamA_PL ?? 0),
      addedTeamB_PL: cumulative.teamB_PL - (priorRow?.teamB_PL ?? 0),
    });
  }

  return rows;
}
