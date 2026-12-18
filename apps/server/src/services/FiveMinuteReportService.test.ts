import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildFiveMinuteReport } from './FiveMinuteReportService.js';

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 13, minute));

function snapshot(minute: number, oddsA: number, oddsB: number) {
  return {
    capturedAt: at(minute),
    teamA: { odds: [oddsA, oddsA + 0.02], pricing: [100, 50] },
    teamB: { odds: [oddsB, oddsB + 0.02], pricing: [70, 30] },
  };
}

describe('buildFiveMinuteReport', () => {
  it('samples at five-minute intervals and carries the latest odds forward', () => {
    const report = buildFiveMinuteReport(
      [snapshot(0, 2, 3), snapshot(2, 2.2, 2.8), snapshot(5, 2.4, 2.6), snapshot(11, 2.5, 2.5)],
      at(30)
    );

    assert.deepEqual(report.map((row) => row.time.toISOString()), [
      at(0).toISOString(),
      at(5).toISOString(),
      at(10).toISOString(),
    ]);
    assert.deepEqual(report.map((row) => row.minutesFromStart), [-30, -25, -20]);
    assert.deepEqual(report.map((row) => row.teamA.odds[0]), [2, 2.4, 2.4]);
    assert.equal(report[1].teamA_PL, report[0].teamA_PL + report[1].addedTeamA_PL);
  });

  it('returns an empty report when no frames were captured', () => {
    assert.deepEqual(buildFiveMinuteReport([], at(30)), []);
  });
});
