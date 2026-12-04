import { metrics } from '../metrics.js';
import { CacheKey } from './cacheKey.js';

/**
 * What the last accepted render of a PAGE (one URL on one device) produced, and whether this render
 * fell short of it.
 *
 * ## The gap this closes
 *
 * A readiness contract bounds what it NAMES, and the most valuable thing on a commerce page cannot
 * usefully be named. Recommendation rails have no server-rendered placeholder — wrapper and content
 * appear in the same frame — so a contract can only assert "every rail that exists is filled", which
 * is true of a page that ended up with one rail instead of three. Measured: a render that satisfied
 * its contract stored 610 product links where the same URL normally stores 674, and every clause
 * held.
 *
 * The page's own history is the oracle that covers it. Nothing has to be written down and nothing
 * rots: the expectation is whatever this page last actually produced.
 *
 * ## Why the unit is the PAGE and not the URL
 *
 * One job renders every device variant of a URL, and the variants are different pages. Measured on
 * the live home page: 625 `img` on desktop, 256 on mobile — a 59% gap against a rule that fires at
 * 50%. A history keyed by URL alone and fed by whichever variant happened to store would report that
 * gap as content loss, and on the `shortfall` series a device artefact and a real regression look
 * identical. So the row is keyed by cache key, exactly as the page itself is.
 *
 * ## Why it converges instead of alarming forever
 *
 * The naive version is a trap. Compare against history, flag anything that dropped, and the first
 * legitimate change — a rail removed site-wide, a product delisted, a redesign — flags that URL on
 * every render from then on. So a shortfall is a VOTE, not a verdict: once the same shortfall has
 * been seen `rebaselineAfter` times in a row the expectation is re-learned and the counter resets.
 * Once is a lost rail; three times in a row is the new shape of the page.
 *
 * ## Where this runs, and what it deliberately does not do
 *
 * On the render-result path, owner-scoped and node-local, exactly like `recordPageClaim` — and
 * best-effort for the same reason: a render must never fail because a regression signal could not
 * be recorded.
 *
 * It does NOT hand the expectation to the renderer at claim time. That would mean a cross-database
 * point read per claimed job, or denormalizing onto RenderSchedule, which is residency-pinned and
 * rewritten on every render. The browser supports being given expectations (it can then hold a
 * render briefly while a shortfall recovers), and a consumer that wants that can plumb it; the
 * detection itself does not need it, because the comparison can happen where the data already is.
 *
 * NOTE: the same comparison exists in the browser package (`readiness.assessExpectations`) for that
 * in-render path. The rule is small but it is the same rule, and the two must agree — change both.
 */

const DEFAULTS = Object.freeze({
	/** Fractional drop that counts as a shortfall. Measured run-to-run churn on these pages is ~5%. */
	tolerance: 0.5,
	/** Consecutive shortfalls after which the expectation is stale and the page has simply changed. */
	rebaselineAfter: 3,
});

const table = () => databases.probe_state.RenderExpectation;

/**
 * Compare one render's observations against what this URL last produced, record what is worth
 * recording, and store the new expectation.
 *
 * Pure decision, impure edges: `assess` below is exported for the tests, because the interesting
 * cases (first render, churn, convergence) are all in the rule rather than in the storage.
 */
export const assess = (learned, stored, policy = DEFAULTS) => {
	const previous = stored?.counts ?? null;
	// A first render has nothing to regress from, and treating "unknown" as "zero" would make every
	// new URL look broken.
	if (!previous) return { shortfalls: [], rebaselined: false, next: { counts: learned, consecutive: 0 } };

	const shortfalls = [];
	for (const [name, count] of Object.entries(learned)) {
		const expected = previous[name];
		// No history for this observation, or the page never had any: nothing to fall short OF.
		if (typeof expected !== 'number' || expected <= 0) continue;
		if (count < expected * (1 - policy.tolerance)) shortfalls.push({ name, expected, got: count });
	}

	if (!shortfalls.length) return { shortfalls: [], rebaselined: false, next: { counts: learned, consecutive: 0 } };

	const consecutive = (stored.consecutiveShortfalls ?? 0) + 1;
	// Enough renders have agreed on the drop that it is the page, not the render. Accept it, re-learn
	// from this render, and reset — so the next real regression is judged against the page as it is.
	if (consecutive >= policy.rebaselineAfter) {
		return { shortfalls: [], rebaselined: true, next: { counts: learned, consecutive: 0 } };
	}
	// Still suspicious: report it, and KEEP the old expectation. Learning from a render we believe is
	// short would ratchet the expectation down to whatever the page just failed to produce, which is
	// exactly how a real regression would erase its own evidence.
	return { shortfalls, rebaselined: false, next: { counts: previous, consecutive } };
};

/**
 * Read this page's history, parsed. `null` when there is none, and ALSO when it cannot be read: the
 * store gate (util/storeGate.js) reads it before deciding whether to store, and a history it cannot
 * read must never stop a render being stored. Never throws.
 */
export const readExpectation = async (cacheKey) => {
	try {
		return await readRow(cacheKey);
	} catch (error) {
		noteFailure(error, cacheKey);
		return null;
	}
};

const readRow = async (cacheKey) => {
	const stored = await table().get({
		id: cacheKey,
		select: ['counts', 'consecutiveShortfalls', 'bytes', 'holds', 'heldSince'],
	});
	if (!stored) return null;
	return {
		counts: safeParse(stored.counts),
		consecutiveShortfalls: stored.consecutiveShortfalls,
		bytes: typeof stored.bytes === 'number' ? stored.bytes : null,
		holds: typeof stored.holds === 'number' ? stored.holds : 0,
		heldSince: typeof stored.heldSince === 'number' ? stored.heldSince : null,
	};
};

/** The shortfall warning and its series, for a verdict from `assess`. */
const reportShortfalls = (url, deviceType, readiness, verdict) => {
	for (const shortfall of verdict.shortfalls) metrics.renderReadinessShortfall(readiness.contract, shortfall.name);
	if (verdict.shortfalls.length) {
		logger.warn(
			`Prerender ${url} (${deviceType}): rendered fewer than this page last produced — ` +
				verdict.shortfalls.map((s) => `${s.name} ${s.got} vs ${s.expected}`).join(', ')
		);
	}
};

/**
 * Record one render's readiness observations against this page's history. Never throws.
 *
 * `readiness` is the report the browser posted for this device's variant (`VariantMetadata.readiness`);
 * `learned` on it is the observation counts. Called once per stored variant, from the render-result
 * path, with the URL the job was scheduled under and the variant's device.
 *
 * With the store gate on, the result path has already read the row (`preloaded`: the parsed history,
 * or null for none) and passes the page's decoded size (`bytes`), which the gate compares next time.
 * `accepted` means the gate stored this render only because the shape it held persisted: the history
 * is re-learned from it, whatever `assess` would have kept. Storing always clears the hold streak.
 */
export const recordReadinessExpectation = async (
	{ url, deviceType },
	readiness,
	policy = DEFAULTS,
	{ preloaded, bytes, accepted = false } = {}
) => {
	const cacheKey = CacheKey.toCacheKey({ url, deviceType });
	try {
		const learned = readiness?.learned;
		// Not preloaded: read here, and a read that fails abandons the write rather than replacing the
		// history with a fresh row.
		const parsed = preloaded !== undefined ? preloaded : await readRow(cacheKey);
		// Nothing observed means nothing to compare and nothing to store — a contract with no
		// `observe` clauses, or a renderer that predates the field. A hold streak a clause gate left
		// on such a page is still cleared: it stored.
		if (!hasObservations(learned)) {
			if (parsed?.holds) await table().patch(cacheKey, { holds: 0, heldSince: null, updatedAt: new Date() });
			return;
		}

		const verdict = accepted
			? { shortfalls: [], rebaselined: true, next: { counts: learned, consecutive: 0 } }
			: assess(learned, parsed, policy);

		reportShortfalls(url, deviceType, readiness, verdict);
		if (verdict.rebaselined) metrics.renderReadinessRebaseline(readiness.contract);

		// Written on EVERY governed render, even when `assess` kept the old counts: the write is what
		// refreshes the table's expiration, so a page still in rotation never has its history reclaimed.
		const fields = {
			counts: JSON.stringify(verdict.next.counts),
			consecutiveShortfalls: verdict.next.consecutive,
			...(typeof bytes === 'number' ? { bytes } : {}),
			...(parsed?.holds ? { holds: 0, heldSince: null } : {}),
			updatedAt: new Date(),
		};
		// patch cannot create and put would clobber nothing else here, but the read already happened
		// for the comparison, so choosing costs nothing extra.
		if (parsed) await table().patch(cacheKey, fields);
		else await table().put(cacheKey, { cacheKey, ...fields });
	} catch (error) {
		noteFailure(error, cacheKey);
	}
};

/**
 * Record that the store gate held this page's render: one more in the streak, and when it began. The
 * counts are NOT touched. Learning from a render that was not stored would ratchet the expectation
 * down to the broken shape, and `assess`'s own rebaseline after three shortfalls would then let the
 * fourth broken render through: acceptance is the gate's decision (`acceptAfter` over
 * `acceptAfterMs`), not a count of warnings. The shortfall warning and series still fire, so the
 * content-drop signal reads the same whether the gate holds or not. Never throws.
 */
export const recordHold = async ({ url, deviceType }, readiness, history, { holds, heldSince }) => {
	const cacheKey = CacheKey.toCacheKey({ url, deviceType });
	try {
		if (readiness && hasObservations(readiness.learned)) {
			reportShortfalls(url, deviceType, readiness, assess(readiness.learned, history));
		}
		const fields = { holds, heldSince, updatedAt: new Date() };
		if (history) await table().patch(cacheKey, fields);
		else await table().put(cacheKey, { cacheKey, counts: '{}', consecutiveShortfalls: 0, ...fields });
	} catch (error) {
		noteFailure(error, cacheKey);
	}
};

/** `learned` carries at least one observation — `{}` is what a contract with no `observe` clauses posts. */
export const hasObservations = (learned) => !!learned && typeof learned === 'object' && Object.keys(learned).length > 0;

const FAILURE_WARN_EVERY = 1000;
let recordFailures = 0;

// Once, then every thousandth. If the table is missing on a node (a schema that did not load) this
// path fails on EVERY governed render — thousands an hour per node — and a warn per render is the
// flood, not the signal. The count says how long it has been going on.
const noteFailure = (error, cacheKey) => {
	if (recordFailures++ % FAILURE_WARN_EVERY === 0) {
		logger.warn(
			error,
			`Prerender: could not record the readiness expectation for ${cacheKey} (${recordFailures} failure(s) on this node so far)`
		);
	}
};

const safeParse = (value) => {
	try {
		const parsed = JSON.parse(value ?? 'null');
		return parsed && typeof parsed === 'object' ? parsed : null;
	} catch {
		// A row we cannot read is a row we re-learn from this render, which is the same self-healing
		// path as a first render.
		return null;
	}
};
