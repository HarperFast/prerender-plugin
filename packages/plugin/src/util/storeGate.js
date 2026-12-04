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
 *
 * ## When a criterion fails on most renders of a page type: the template changed
 *
 * Per-page acceptance bounds a hold at about 12 hours, but a template change reaches every page of a type
 * at once, and holding each of them for 12 hours means ~6 renders apiece and their pages on the origin
 * past their swr window: nothing refreshes, at several times the render cost. Some criteria name template
 * markup (an observation's selector, a gated clause), and a redesign that renames it fails every render.
 * A single bad render does not look like that; a template change does. So each worker thread keeps the
 * last `standAsideWindow` judgements per contract, and a criterion that failed on `standAsideShare` (half)
 * of them is STOOD ASIDE: renders that fail only on it are stored and their history re-learned, an error
 * is logged once naming the contract, the criterion and the share, and `stood_aside` is counted per
 * render. It re-arms once its share falls under half the threshold, which it does as histories re-learn.
 * The outage that motivated the gate failed about 9% of renders; at half, it stays held.
 *
 * Population-wide breakage on the render fleet's path alone reads the same as a template change, and is
 * stored the same way: the error line is how an operator tells them apart, and `standAsideShare: 0` (live,
 * through the override layer) holds through it.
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
 * The judgement with the criteria a page type's population has stood aside taken out. Pure. When nothing
 * else failed, the render stores and its history re-learns (`relearn`), so the expectation converges on
 * the new template within one cadence; `stoodAside` names what was set aside, for the log and the count.
 */
export const standAside = (verdict, standing) => {
	if (!verdict.reasons.length || !standing?.size) return verdict;
	const stoodAside = verdict.reasons.filter((reason) => standing.has(reason.name));
	if (!stoodAside.length) return verdict;
	const reasons = verdict.reasons.filter((reason) => !standing.has(reason.name));
	if (reasons.length) return { ...verdict, reasons, stoodAside };
	return { ...verdict, reasons, stoodAside, hold: false, accept: false, relearn: true };
};

/**
 * What a page type's recent renders failed on, per worker thread: the last `standAsideWindow` judgements of
 * each contract, and which criteria are stood aside. `note` records one judgement and returns the criteria
 * that tripped or re-armed with it. Nothing trips until the window is full.
 */
export class Population {
	constructor() {
		this.contracts = new Map();
	}

	note(contract, failedNames, { standAsideShare, standAsideWindow }) {
		if (!(standAsideShare > 0)) {
			this.contracts.clear();
			return [];
		}
		const size = Math.max(1, Math.floor(standAsideWindow));
		let state = this.contracts.get(contract);
		if (!state || state.ring.length !== size) {
			state = { ring: new Array(size).fill(null), next: 0, filled: 0, counts: new Map(), standing: new Set() };
			this.contracts.set(contract, state);
		}
		const evicted = state.ring[state.next];
		if (evicted) for (const name of evicted) this.#count(state, name, -1);
		const names = [...new Set(failedNames)];
		state.ring[state.next] = names.length ? names : null;
		for (const name of names) this.#count(state, name, 1);
		state.next = (state.next + 1) % size;
		state.filled = Math.min(state.filled + 1, size);

		const events = [];
		if (state.filled < size) return events;
		for (const [name, n] of state.counts) {
			const share = n / size;
			if (!state.standing.has(name) && share >= standAsideShare) {
				state.standing.add(name);
				events.push({ name, state: 'stood-aside', share, window: size });
			}
		}
		for (const name of state.standing) {
			const share = (state.counts.get(name) ?? 0) / size;
			if (share < standAsideShare / 2) {
				state.standing.delete(name);
				events.push({ name, state: 're-armed', share, window: size });
			}
		}
		return events;
	}

	standing(contract) {
		return this.contracts.get(contract)?.standing ?? EMPTY;
	}

	#count(state, name, delta) {
		const n = (state.counts.get(name) ?? 0) + delta;
		if (n > 0) state.counts.set(name, n);
		else state.counts.delete(name);
	}
}

const EMPTY = new Set();

/** This thread's population. Module state on purpose: it is a rate over this thread's recent results. */
export const population = new Population();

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
