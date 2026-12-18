import crypto from 'crypto';
import type { Request, Response } from 'express';
import { Match } from '../models/Match.js';
import { OddsSnapshot } from '../models/OddsSnapshot.js';
import { OddsService } from '../services/OddsService.js';
import { calculateMatchBook, calculateMatchBookHighLow } from '../services/BookService.js';
import { isPolling } from '../services/PollingService.js';
import { archiveMatch } from '../services/ArchiveService.js';
import { scheduleMatchById } from '../services/MatchScheduler.js';
import { config } from '../config/env.js';
import { buildFiveMinuteReport } from '../services/FiveMinuteReportService.js';

const SNAPSHOT_WINDOW_SIZE = 30;
const FRAMES_DEFAULT_LIMIT = 50;
const FRAMES_MAX_LIMIT = 200;

const oddsService = new OddsService();

/**
 * Constant-time password check. Hashing first keeps both inputs the same
 * length, so timingSafeEqual cannot throw and the comparison leaks nothing
 * about the expected value's length.
 */
function matchesDeletePassword(candidate: string): boolean {
  const a = crypto.createHash('sha256').update(candidate).digest();
  const b = crypto.createHash('sha256').update(config.deletePassword).digest();
  return crypto.timingSafeEqual(a, b);
}

/** POST /api/match/import — Import matches from event IDs */
export async function importMatches(req: Request, res: Response) {
  try {
    let rawIds = req.body.eventIds || req.body.eventId;
    if (!rawIds) {
      return res.status(400).json({ error: 'eventIds is required' });
    }

    // Normalize input: accept array or comma/newline-separated string
    let ids: string[] = [];
    if (Array.isArray(rawIds)) {
      ids = rawIds;
    } else if (typeof rawIds === 'string') {
      ids = rawIds.split(/[\s,]+/).filter(Boolean);
    }

    if (ids.length === 0) {
      return res.status(400).json({ error: 'No valid event IDs found' });
    }

    const imported: any[] = [];
    const errors: any[] = [];

    for (const eventId of ids) {
      try {
        const details = await oddsService.getEventDetails(eventId);
        const name = `${details.team1} vs ${details.team2}`;
        const startTime = details.openDate ? new Date(details.openDate) : new Date();

        const match = await Match.findOneAndUpdate(
          { eventId },
          {
            $set: {
              marketId: details.marketId,
              name,
              teamA: details.team1,
              teamB: details.team2,
              startTime,
            },
            $setOnInsert: {
              status: 'upcoming',
              oddsHistory: [],
            },
          },
          { new: true, upsert: true }
        );

        // Open the polling window now if startTime is already within the lead time.
        void scheduleMatchById(match._id.toString());

        imported.push(match);
      } catch (err: any) {
        errors.push({ id: eventId, message: err.message || 'Failed to import' });
      }
    }

    res.json({
      message: `Finished importing. Success: ${imported.length}, Failed: ${errors.length}`,
      matches: imported,
      errors: errors.length > 0 ? errors : undefined,
    });
  } catch (error: any) {
    console.error('[MatchController] Import error:', error);
    res.status(500).json({ error: error.message || 'Internal error handling import' });
  }
}

/** POST /api/match/import-details — Upsert a match from already-fetched event details */
export async function importMatchDetails(req: Request, res: Response) {
  try {
    const { eventId, marketId, team1, team2, name, startTime } = req.body ?? {};

    if (!eventId || !marketId || !team1 || !team2) {
      return res.status(400).json({
        error: 'eventId, marketId, team1, and team2 are required',
      });
    }

    const matchName = name || `${team1} vs ${team2}`;

    const matchStartTime = startTime ? new Date(startTime) : null;

    const match = await Match.findOneAndUpdate(
      { eventId },
      {
        $set: {
          marketId,
          name: matchName,
          teamA: team1,
          teamB: team2,
          ...(matchStartTime ? { startTime: matchStartTime } : {}),
        },
        $setOnInsert: {
          // Only set startTime here if it's NOT already in $set (to avoid MongoDB conflict)
          ...(!matchStartTime ? { startTime: new Date() } : {}),
          status: 'upcoming',
          oddsHistory: [],
        },
      },
      { new: true, upsert: true }
    );

    // Open the polling window now if startTime is already within the lead time.
    void scheduleMatchById(match._id.toString());

    res.json({
      message: 'Match saved successfully',
      match,
    });
  } catch (error: any) {
    console.error('[MatchController] Import details error:', error);

    // Friendly message for MongoDB duplicate-key errors
    if (error.code === 11000 || (error.message && error.message.includes('E11000'))) {
      const keyMatch = error.message?.match(/dup key: \{([^}]+)\}/);
      const keyInfo = keyMatch ? keyMatch[1].trim() : 'unknown field';
      return res.status(409).json({
        error: `Duplicate entry detected (${keyInfo}). This match may already exist or there is a stale database index. Please check your existing matches or contact support if this persists.`,
      });
    }

    res.status(500).json({ error: error.message || 'Failed to import match details' });
  }
}

/** GET /api/matches — List all matches */
export async function listMatches(_req: Request, res: Response) {
  try {
    const matches = await Match.find().sort({ startTime: 1 }).lean();
    const matchesWithPolling = matches.map((m: any) => ({
      ...m,
      isPolling: isPolling(m._id.toString()),
    }));
    res.json(matchesWithPolling);
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to fetch matches' });
  }
}

/** GET /api/match/:id — Get single match with snapshots + book */
export async function getMatch(req: Request, res: Response) {
  try {
    const match = await Match.findById(req.params.id)
      .select({
        eventId: 1,
        marketId: 1,
        name: 1,
        teamA: 1,
        teamB: 1,
        startTime: 1,
        pollingStartedAt: 1,
        lastSuccessfulPollAt: 1,
        consecutiveFailures: 1,
        lastPollError: 1,
        status: 1,
        finalBook: 1,
        bookHighLow: 1,
        totalSnapshotCount: 1,
        createdAt: 1,
        updatedAt: 1,
      })
      .lean();

    if (!match) return res.status(404).json({ error: 'Match not found' });

    const matchId = req.params.id;

    // A stored count of 0 is ambiguous — it is also the schema default — so
    // recount only in that case rather than trusting it. (`??` would not, since
    // 0 is not nullish.)
    const hasStoredCount = typeof match.totalSnapshotCount === 'number' && match.totalSnapshotCount > 0;

    const [snapshotCountFromDb, latestSnapshotsDesc, resolvedHighLow] = await Promise.all([
      hasStoredCount
        ? Promise.resolve(match.totalSnapshotCount as number)
        : OddsSnapshot.countDocuments({ matchId }),
      OddsSnapshot.find({ matchId })
        .sort({ capturedAt: -1 })
        .limit(SNAPSHOT_WINDOW_SIZE)
        .select({ matchId: 1, sequenceId: 1, capturedAt: 1, teamA: 1, teamB: 1 })
        .lean(),
      // Cached by the poll loop; scanned only for matches predating the cache.
      match.bookHighLow ?? calculateMatchBookHighLow(matchId),
    ]);

    // Keep payload chronological for consumers that assume oldest -> newest ordering.
    const snapshots = latestSnapshotsDesc.reverse();
    const totalSnapshotCount = snapshotCountFromDb;
    const bookHighLow = resolvedHighLow;
    let finalBook = match.finalBook;

    // Backfill anything this match was missing, so the next read is a plain lookup.
    const backfill: Record<string, unknown> = {};
    if (!finalBook) {
      finalBook = await calculateMatchBook(matchId);
      backfill.finalBook = finalBook;
      backfill.totalSnapshotCount = totalSnapshotCount;
    }
    if (!match.bookHighLow) backfill.bookHighLow = bookHighLow;

    if (Object.keys(backfill).length > 0) {
      await Match.findByIdAndUpdate(matchId, { $set: backfill });
    }

    res.json({ ...match, snapshots, totalSnapshotCount, finalBook, bookHighLow });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to fetch match' });
  }
}

/** A query value as a Date, or null when absent or unparseable. */
function readDate(value: unknown): Date | null {
  if (typeof value !== 'string' || !value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * GET /api/match/:id/frames?before=&limit=&from=&to= — captured frames, newest first.
 *
 * Cursor-paged on the frame number (sequenceId) rather than page/skip: a live
 * match keeps adding frames at the top, which would shift every numbered page
 * and make infinite scroll repeat or skip rows. "Frames older than #N" stays
 * stable no matter how many arrive, and is a straight index walk at any depth.
 *
 * `from`/`to` narrow the list to a capture-time window (inclusive). The first
 * page (no `before`) also carries the window's frame count and the match's
 * first/last capture times, so the client can label and bound its time picker.
 */
export async function getMatchFrames(req: Request, res: Response) {
  try {
    const matchId = req.params.id;
    const requested = Number.parseInt(String(req.query.limit ?? FRAMES_DEFAULT_LIMIT), 10) || FRAMES_DEFAULT_LIMIT;
    const limit = Math.min(FRAMES_MAX_LIMIT, Math.max(1, requested));
    const before = Number.parseInt(String(req.query.before ?? ''), 10);
    const from = readDate(req.query.from);
    const to = readDate(req.query.to);

    const capturedAt: Record<string, Date> = {};
    if (from) capturedAt.$gte = from;
    if (to) capturedAt.$lte = to;
    const base: Record<string, unknown> = { matchId };
    if (from || to) base.capturedAt = capturedAt;

    const filter: Record<string, unknown> = { ...base };
    if (Number.isFinite(before)) filter.sequenceId = { $lt: before };
    const isFirstPage = !Number.isFinite(before);

    const [rows, total, firstFrame, lastFrame] = await Promise.all([
      // One extra row tells us whether another page exists without a count.
      OddsSnapshot.find(filter)
        .sort({ sequenceId: -1 })
        .limit(limit + 1)
        .select({ sequenceId: 1, capturedAt: 1, teamA: 1, teamB: 1 })
        .lean(),
      isFirstPage ? OddsSnapshot.countDocuments(base) : null,
      isFirstPage ? OddsSnapshot.findOne({ matchId }).sort({ sequenceId: 1 }).select({ capturedAt: 1 }).lean() : null,
      isFirstPage ? OddsSnapshot.findOne({ matchId }).sort({ sequenceId: -1 }).select({ capturedAt: 1 }).lean() : null,
    ]);

    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore ? items[items.length - 1].sequenceId : null;

    res.json({
      items,
      nextCursor,
      hasMore,
      ...(isFirstPage
        ? {
            total,
            bounds: {
              first: firstFrame?.capturedAt ?? null,
              last: lastFrame?.capturedAt ?? null,
            },
          }
        : {}),
    });
  } catch (error: any) {
    console.error('[MatchController] Frames error:', error);
    res.status(500).json({ error: 'Failed to load frames' });
  }
}

/** GET /api/match/:id/five-minute-report — odds and cumulative book at five-minute intervals */
export async function getFiveMinuteReport(req: Request, res: Response) {
  try {
    const match = await Match.findById(req.params.id)
      .select({ startTime: 1 })
      .lean();

    if (!match) return res.status(404).json({ error: 'Match not found' });

    const snapshots = await OddsSnapshot.find({ matchId: req.params.id })
      .sort({ capturedAt: 1, sequenceId: 1 })
      .select({ capturedAt: 1, teamA: 1, teamB: 1 })
      .lean();

    res.json({ items: buildFiveMinuteReport(snapshots, match.startTime) });
  } catch (error: any) {
    console.error('[MatchController] Five-minute report error:', error);
    res.status(500).json({ error: 'Failed to load five-minute report' });
  }
}

/** DELETE /api/match/:id — Delete match with password protection */
export async function deleteMatch(req: Request, res: Response) {
  try {
    const matchId = req.params.id;
    const { password } = req.body;

    if (!config.deletePassword) {
      return res.status(503).json({
        error: 'Deletion is disabled: DELETE_PASSWORD is not configured on the server.',
      });
    }

    if (typeof password !== 'string' || !matchesDeletePassword(password)) {
      return res.status(401).json({ error: 'Unauthorized: Invalid password' });
    }

    if (isPolling(matchId)) {
      return res.status(400).json({
        error: 'Cannot delete: Polling is still running. Stop it first.',
      });
    }

    // Preserve the match and its frames before removing them. If this throws,
    // the delete does not proceed — losing the data silently would be worse
    // than refusing to delete.
    const archive = await archiveMatch(matchId);
    if (!archive) return res.status(404).json({ error: 'Match not found' });

    await OddsSnapshot.deleteMany({ matchId });
    await Match.findByIdAndDelete(matchId);

    res.json({
      message: `Match deleted. ${archive.frameCount} frame${archive.frameCount === 1 ? '' : 's'} archived.`,
      archiveId: archive.archiveId,
      frameCount: archive.frameCount,
    });
  } catch (error: any) {
    console.error('[MatchController] Delete error:', error);
    res.status(500).json({ error: 'Internal server error while deleting.' });
  }
}

/** POST /api/match/:id/lock — Lock a book entry */
export async function lockBook(req: Request, res: Response) {
  try {
    const matchId = req.params.id;
    const { currentOdds } = req.body;

    const match = await Match.findById(matchId);
    if (!match) return res.status(404).json({ error: 'Match not found' });

    match.oddsHistory.push({
      timestamp: new Date(),
      teamA: currentOdds.teamA,
      teamB: currentOdds.teamB,
      locked: true,
    });

    await match.save();

    const finalBook = await calculateMatchBook(matchId);

    res.json({
      message: 'Book locked successfully',
      finalBook,
      match,
    });
  } catch (error) {
    console.error('[MatchController] Lock error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}
