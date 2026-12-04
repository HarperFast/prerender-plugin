import { config } from '../config.js';
import { MINUTE } from './time.js';

// The history the gate reads and the streak it writes live in the expectation store; re-exported so
// the result path has one import for the gate.
export { readExpectation, recordHold } from './readinessExpectation.js';

/**
 * THE STORE GATE: never replace a stored page with a render that is not a complete page of its type.
 *
 * ## The gap it closes
 *
 * Everything upstream of storing is built so that an incomplete render costs TIME, never content. A
 * readiness contract that does not hold ends its wait at the rot valve or the deadline, the fallback
 * settle runs, and whatever the page then holds is posted. That asymmetry is right for the wait: a
 * contract is written against a template, templates change, and a clause that can never hold must not
 * stall every render of its page type. It is wrong for the STORE, because the store is the thing a
 * crawler reads for a whole cadence.
 *
 * Measured on a customer deployment during a front-end rollout, when the render fleet's path got the
 * old build's HTML while the old build's script chunks answered 404: the islands those chunks drive
 * never hydrated, the contract's hydration clause never held, the rot valve stood it aside, and about
 * 9% of product renders were stored at ~96 KB against ~1.1 MB with 0 product links, each served for a
 * full cadence. The expectation store (util/readinessExpectation.js) logged every one of them as a
 * shortfall and kept nothing.
 *
 * ## What holds a render
 *
 * Two checks that need no selector of their own, and one that names the template's own invariant:
 *
 *  - COLLAPSE against the page's own history: an observation under `collapseBelow` (10%) of what this
 *    page (URL + device) last stored. The history is the oracle that cannot rot, and the threshold is
 *    far below the 50% shortfall WARNING on purpose. On that deployment, in normal operation, product
 *    links fell under 10% of a page's history about 200 times a day (mostly pages that lost every rail,
 *    and renders that never hydrated) and between 10% and 40% about 400 times a day (rails that came
 *    back shorter, which a gate should store). During the rollout the under-10% class ran at ~1,300 an
 *    hour and the 10-40% class did not move.
 *  - BYTES against the last stored render: the decoded page under `bytesCollapseBelow` (20%) of it. It
 *    names nothing in the page, so no template change can rot it. Low because size legitimately moves
 *    with the site: a fresh render measured 0.99-2.22x the same page stored 8-21h earlier, across a build
 *    change, while the broken renders were 0.08-0.17x.
 *  - `clauses`: readiness clauses that must hold in the serialized DOM (the verdict is restated against
 *    it, so a clause the rot valve stood aside reads unmet). For clauses no starved render can fake and
 *    every complete page satisfies, such as islands having hydrated. This one applies to a first render
 *    too: with no stored page the bot gets the origin, which is the page a browser shows.
 *
 * ## What a hold does
 *
 * Nothing is stored. The page already stored stays exactly as it was: servable through `page.swrTtl`,
 * like the page of any failed render, and past that the bot gets the origin (its answer is the truth;
 * extending an old snapshot's life is not this module's call). The URL renders again soon, on a backoff
 * of doubling leases rather than its cadence, so a transient cause (a rollout skew, an API outage) is
 * re-rendered past within minutes to hours and the old page rarely leaves its window.
 *
 * ## When a held shape is accepted
 *
 * A shape that persists is the page's new shape: a template redesign that removes the rails, a page
 * type that loses an island for good. Once `acceptAfter` renders in a row were held AND `acceptAfterMs`
 * has passed since the first, the next render that still fails is stored and the history re-learned
 * from it. Both, because the expectation store's own rule (three shortfalls in a row) would accept a
 * broken page three lease-scale retries into an outage that lasts hours; the rollouts that motivated
 * this lasted 4-7 hours, and `acceptAfterMs` defaults to 12. Retries are spaced to land one at that mark.
 */

export const storeGatePolicy = () => config.render.storeGate;

const asArray = (value) => (Array.isArray(value) ? value : []);

/**
 * The gate's decision for one rendered variant. Pure.
 *
 * `render`: `{ learned, bytes, unmet }` — the observation counts the browser posted, the decoded size,
 * and the names of the clauses unmet in the serialized DOM. `history`: the page's parsed expectation
 * row (`readExpectation`) or null. Returns `{ hold, accept, reasons, holds, heldSince }`: `holds` and
 * `heldSince` are the streak as it stands BEFORE this render; `reasons` is empty when nothing failed.
 */
export const judgeStore = ({ learned, bytes, unmet }, history, policy, now) => {
	const reasons = [];
	const counts = history?.counts;
	if (counts && policy.collapseBelow > 0 && learned && typeof learned === 'object') {
		for (const [name, got] of Object.entries(learned)) {
			const expected = counts[name];
			if (typeof expected !== 'number' || typeof got !== 'number' || expected < policy.collapseMinExpected) continue;
			if (got < expected * policy.collapseBelow) reasons.push({ kind: 'collapse', name, expected, got });
		}
	}
	const storedBytes = history?.bytes;
	if (
		policy.bytesCollapseBelow > 0 &&
		typeof bytes === 'number' &&
		typeof storedBytes === 'number' &&
		storedBytes > 0 &&
		bytes < storedBytes * policy.bytesCollapseBelow
	) {
		reasons.push({ kind: 'bytes', name: 'bytes', expected: storedBytes, got: bytes });
	}
	const gated = new Set(asArray(policy.clauses));
	for (const name of asArray(unmet)) if (gated.has(name)) reasons.push({ kind: 'clause', name });

	const holds = history?.holds ?? 0;
	const heldSince = history?.heldSince ?? null;
	if (!reasons.length) return { hold: false, accept: false, reasons, holds, heldSince };
	const accept = holds >= policy.acceptAfter && heldSince !== null && now - heldSince >= policy.acceptAfterMs;
	return { hold: !accept, accept, reasons, holds, heldSince };
};

/**
 * How long until a held URL renders again. Doubling leases from the streak (2, 4, 8... leases), never
 * past the page's own cadence, and never past the acceptance mark while it is still ahead: so a held
 * shape is re-rendered at the mark rather than one long backoff after it. Whole minutes, like every
 * schedule write.
 *
 * `holds` is the streak INCLUDING this hold; `heldSince` when it began.
 */
export const holdRetryWait = ({ holds, heldSince }, cadence, now, policy, leaseMs) => {
	let wait = leaseMs * 2 ** Math.min(30, Math.max(1, holds));
	const toMark = heldSince + policy.acceptAfterMs - now;
	wait = toMark > 0 ? Math.min(wait, Math.max(leaseMs, toMark)) : Math.min(wait, 2 * leaseMs);
	if (typeof cadence === 'number' && cadence > 0) wait = Math.min(wait, cadence);
	return Math.max(MINUTE, Math.floor(wait / MINUTE) * MINUTE);
};

/** `product-links 0 vs 300, bytes 98304 vs 1126400, hydrated unmet` — for the log lines. */
export const describeReasons = (reasons) =>
	reasons.map((r) => (r.kind === 'clause' ? `${r.name} unmet` : `${r.name} ${r.got} vs ${r.expected}`)).join(', ');
