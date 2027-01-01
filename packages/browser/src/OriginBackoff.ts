import logger from './util/Logger.js';
import { settings } from './settings.js';
import { renderPhaseOf } from './util/renderPhase.js';

/**
 * ORIGIN BACKOFF: this worker renders on fewer slots while the origin is failing its navigations.
 *
 * WHY HERE, AND NOT IN THE QUEUE. The queue only learns that a render failed when its result is posted, and
 * it serves a fleet rendering for every route at once; an origin outage is usually narrower than that (one
 * backend behind one kind of page). The renderer is the one client that sees its own requests to the origin
 * fail, as they fail, so it is the one that backs them off. Each worker judges only its own navigations and
 * needs nothing from the queue or the other workers.
 *
 * WHAT COUNTS. A navigation the origin failed: the document never arrived (a navigation timeout, a refused
 * or reset connection: anything `page.goto` threw), or it arrived with 408, 429 or a 5xx. A navigation whose
 * document took at least `slowMs` to arrive is SLOW, and counts with the failed ones. Everything else the
 * origin answered, including a 404 or a redirect, counts as answered: those are verdicts about one page, not
 * distress. A render that never reached the origin (no page could be opened, a protocol fault) says nothing
 * about it and is not counted.
 *
 * WHY SLOW COUNTS. An overloaded origin slows down before it fails, and a worker that only counts failures
 * keeps its full concurrency through the slowdown. A fixed number of slots does lower the request RATE as
 * documents slow, but it raises the number of requests the origin holds open at once, since more of each
 * render is spent waiting on it. Requests held open are what an overloaded origin is short of. The document's
 * time is the origin's: the prefetch's fetch when the document came from one (documentPrefetch.ts), the
 * navigation's time to the document's headers when the render fetched it itself, and nothing for a document
 * reused from another device, which the origin never served again.
 *
 * THE CURVE, judged once per `windowMs` on the window just closed:
 *   - at least `minNavigations` navigations and at least `failureShare` of them failed or slow: HALVE the
 *     share of render slots in use (never below one slot, which keeps a trickle of renders asking whether the
 *     origin is back);
 *   - fewer than `minNavigations`, but still failing at that share: HOLD. A worker already down to one slot
 *     sees few navigations a window, and a thin sample of failures is not a reason to ramp back up;
 *   - otherwise: add back `recoverStep` of the full concurrency (a window with nothing in it counts as
 *     healthy, so an idle worker recovers).
 * Immediate cut, gradual recovery: the asymmetry a backoff needs, so a recovering origin is not handed the
 * full fleet the minute it answers once.
 *
 * The claim size follows the same share, so a worker that renders on fewer slots does not hold leases for
 * jobs it cannot start; they stay in the queue for a worker that can.
 *
 * A FAILED JOB HOLDS ITS SLOT AS LONG AS A HEALTHY ONE (`holdFor`). Slots bound the renders in flight, not
 * the rate they start at, and a render the origin fails fast (a 503 at once, a refused connection) frees its
 * slot in milliseconds instead of the seconds a healthy render takes. On slots alone, a worker cut to one slot
 * against an origin failing every request at once would ask it far more often than at full concurrency when
 * healthy. So a job with a failed navigation keeps its slot until it has taken as long as this worker's recent
 * healthy jobs (a moving average), and the request rate falls with the share of slots, whatever the failure
 * looks like. A slow navigation needs no hold: it already took long.
 */

export type OriginVerdict = 'answered' | 'slow' | 'failed';

const distressStatus = (statusCode: number) => statusCode === 408 || statusCode === 429 || statusCode >= 500;

/**
 * The document time at or over which an answered navigation counts as slow, ms; 0 when slowness is not
 * counted. `originBackoff.slowMs` when set, else half the longest wait for a document this worker allows: the
 * navigation cap (`navigation.navigationTimeoutMs`), or the whole render budget when there is no cap.
 */
export function slowDocumentMs(): number {
	const { slowMs } = settings.originBackoff;
	if (typeof slowMs === 'number') return slowMs;
	const navigation = settings.config.navigation;
	return Math.round((navigation.navigationTimeoutMs || navigation.renderBudgetMs) / 2);
}

/**
 * What one finished render variant says about the origin: `failed`, `slow`, `answered`, or null when the
 * render never got as far as the origin. `documentMs` is how long the origin took to deliver this variant's
 * document, when it served one (see WHY SLOW COUNTS above).
 */
export function originVerdict(
	error: unknown,
	statusCode: number | undefined,
	documentMs?: number
): OriginVerdict | null {
	// A status the document arrived with decides, whatever was thrown after it: the renderer aborts its own
	// navigation signal on a document of 400 or more, and that abort must not read as the origin failing.
	if (typeof statusCode === 'number' && statusCode > 0) {
		if (distressStatus(statusCode)) return 'failed';
		const slowAt = slowDocumentMs();
		return slowAt > 0 && typeof documentMs === 'number' && documentMs >= slowAt ? 'slow' : 'answered';
	}
	if (error && renderPhaseOf(error) === 'navigation') {
		// A redirect loop is the origin answering, over and over: a page's verdict, not distress.
		if (error instanceof Error && error.message.startsWith('net::ERR_TOO_MANY_REDIRECTS')) return 'answered';
		return 'failed';
	}
	return null;
}

// A floor on the share kept, far under one slot of any real concurrency: `slots` rounds up to one anyway.
const MIN_SHARE = 1 / 64;

/** A failed job's hold before this worker has timed a healthy one, ms: the low end of a real page's render. */
export const FAILED_JOB_HOLD_SEED_MS = 2000;
// Weight of the newest healthy job in the moving average: about the last ten jobs.
const HEALTHY_JOB_WEIGHT = 0.1;

export class OriginBackoff {
	/** The share of render slots (and of the claim size) in use: 1 is the configured concurrency. */
	share = 1;

	private windowStart: number;
	private answered = 0;
	private slow = 0;
	private failed = 0;

	constructor(private readonly now: () => number = Date.now) {
		this.windowStart = now();
	}

	/** Count one finished render variant's navigation. */
	record(verdict: OriginVerdict | null): void {
		if (verdict === null || !settings.originBackoff.enabled) return;
		this.roll();
		if (verdict === 'failed') this.failed++;
		else if (verdict === 'slow') this.slow++;
		else this.answered++;
	}

	/**
	 * A finished job: its wall time on its slot, ms, and what each of its variants said about the origin. Returns
	 * how much longer the job must hold its slot, ms: 0 unless the origin failed one of its navigations, in which
	 * case the job is held until it has taken as long as a healthy job (A FAILED JOB HOLDS ITS SLOT, above). An
	 * all-answered job updates the healthy average.
	 */
	holdFor(jobMs: number, verdicts: Array<OriginVerdict | null>): number {
		if (!settings.originBackoff.enabled || !Number.isFinite(jobMs)) return 0;
		const counted = verdicts.filter((v) => v !== null);
		if (counted.length > 0 && counted.every((v) => v === 'answered')) {
			this.healthyJobMs =
				this.healthyJobMs === null ? jobMs : this.healthyJobMs + HEALTHY_JOB_WEIGHT * (jobMs - this.healthyJobMs);
			return 0;
		}
		if (!counted.includes('failed')) return 0;
		return Math.max(0, Math.round((this.healthyJobMs ?? FAILED_JOB_HOLD_SEED_MS) - jobMs));
	}

	/** The moving average of this worker's healthy jobs, ms, or null before it has timed one. */
	healthyJobMs: number | null = null;

	/** True while this worker renders on fewer slots than configured. */
	get backingOff(): boolean {
		return settings.originBackoff.enabled && this.share < 1;
	}

	/** Render slots to use out of `concurrency`: at least one, never more than configured. */
	slots(concurrency: number): number {
		return this.scaled(concurrency);
	}

	/** Jobs to claim at once out of `limit`, at the same share as the slots. */
	claimLimit(limit: number): number {
		return this.scaled(limit);
	}

	private scaled(full: number): number {
		if (!settings.originBackoff.enabled) {
			this.share = 1;
			return full;
		}
		this.roll();
		return Math.max(1, Math.min(full, Math.round(full * this.share)));
	}

	/** Judge every window that has closed since the last call, then start counting the current one. */
	private roll(): void {
		const { windowMs } = settings.originBackoff;
		const now = this.now();
		const elapsed = now - this.windowStart;
		// A clock reading that is not a number would make `windowStart` NaN for good, and every later call would
		// judge a window of one navigation. Start the window over at this reading instead; the share stays.
		if (!Number.isFinite(elapsed)) {
			this.windowStart = now;
			return;
		}
		if (elapsed < windowMs) return;
		const windows = Math.floor(elapsed / windowMs);
		this.judge(this.answered, this.slow, this.failed);
		// Windows that passed with nothing counted in them: nothing failed in them either.
		for (let i = 1; i < windows && this.share < 1; i++) this.judge(0, 0, 0);
		this.windowStart += windows * windowMs;
		this.answered = 0;
		this.slow = 0;
		this.failed = 0;
	}

	private judge(answered: number, slow: number, failed: number): void {
		const { minNavigations, failureShare, recoverStep, windowMs } = settings.originBackoff;
		const navigations = answered + slow + failed;
		const failing = navigations > 0 && failed + slow >= failureShare * navigations;
		const before = this.share;
		if (failing && navigations >= minNavigations) {
			this.share = Math.max(MIN_SHARE, this.share / 2);
		} else if (!failing) {
			this.share = Math.min(1, this.share + recoverStep);
		}
		if (this.share === before) return;
		const counts = { navigations, failed, slow, windowSec: Math.round(windowMs / 1000) };
		if (this.share < before) {
			logger.warn(
				{ ...counts, slowMs: slowDocumentMs(), share: this.share, previousShare: before },
				failed >= slow
					? 'the origin is failing most navigations: rendering on fewer slots (originBackoff)'
					: 'the origin is slow on most navigations: rendering on fewer slots (originBackoff)'
			);
		} else {
			logger.info(
				{ ...counts, share: this.share, previousShare: before },
				this.share === 1
					? 'the origin is answering again: back to full concurrency (originBackoff)'
					: 'the origin is answering again: adding render slots back (originBackoff)'
			);
		}
	}
}

let singleton: OriginBackoff | null = null;

/** The process's origin backoff, shared by the claim loop (claim size) and the worker (slots, verdicts). */
export const getOriginBackoff = (): OriginBackoff => (singleton ??= new OriginBackoff());

/** Tests: start from full concurrency, optionally on a clock of their own. */
export const resetOriginBackoff = (now?: () => number): OriginBackoff => (singleton = new OriginBackoff(now));
