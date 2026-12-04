import { test, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { publishDueRows } from './support/keeperStandIn.js';

/**
 * THE STORE GATE (util/storeGate.js, `render.storeGate`): a render that is not a complete page of its
 * type does not replace the page already stored. Pinned here:
 *
 *   - the decision: an observation collapsing under `collapseBelow` of the page's history, the page
 *     shrinking under `bytesCollapseBelow` of its last stored size, a gated clause unmet; and what does
 *     NOT hold (drift between 10% and 50%, small counts, a page with no history);
 *   - what a hold does on the result path: nothing stored for that device, the old page untouched, no
 *     strike, the URL re-filed on a lease-scale backoff with its change mark kept, the streak recorded and
 *     the history NOT learned from;
 *   - acceptance: only after `acceptAfter` holds AND `acceptAfterMs`, and then the history re-learns;
 *   - report mode stores and says what it would have held; off is the old path.
 */

const A = 'https://site.example.com/product/a';
const DEVICES = ['desktop', 'mobile'];
const HOUR = 3_600_000;

const stores = {
	target: new Map(),
	renderSchedule: new Map(),
	prerenderedPage: new Map(),
	renderExpectation: new Map(),
};
let warns = [];
let errors = [];
let analytics = [];

const makeResourceBase = (rows) =>
	class FakeResource {
		constructor(id) {
			this.__id = id;
		}
		async put(data) {
			rows.set(this.__id, { ...data });
		}
		async delete() {
			return rows.delete(this.__id);
		}
		static async get(query) {
			const id = typeof query === 'object' ? query.id : query;
			const row = rows.get(id);
			if (!row) return null;
			const select = typeof query === 'object' ? query.select : undefined;
			if (typeof select === 'string') return row[select];
			if (Array.isArray(select)) return Object.fromEntries(select.map((name) => [name, row[name]]));
			return { ...row };
		}
		static async put(id, data) {
			return new this(id).put({ ...data });
		}
		static async patch(id, data) {
			rows.set(id, { ...(rows.get(id) ?? {}), ...data });
		}
		static async delete(id) {
			return new this(id).delete();
		}
		static async *search(query = {}) {
			const [condition] = query.conditions ?? [];
			const floor = condition ? Number(condition.value) : Number.NEGATIVE_INFINITY;
			const matching = [...rows.entries()]
				.map(([cacheKey, row]) => ({ cacheKey, ...row }))
				.filter((row) => Number(row.nextRenderTime) >= floor)
				.sort((a, b) => Number(a.nextRenderTime) - Number(b.nextRenderTime))
				.slice(0, query.limit ?? Infinity);
			for (const row of matching) yield row;
		}
	};

let RenderQueue, config, funnel, CacheKey, judgeStore, holdRetryWait, standAside, Population, population;
const sabs = new Map();

before(async () => {
	globalThis.Resource = class {};
	globalThis.server = {
		hostname: 'test-node',
		nodes: [],
		config: { http: { port: 9926 } },
		recordAnalytics: (...args) => analytics.push(args),
	};
	globalThis.logger = {
		debug() {},
		info() {},
		warn: (msg) => warns.push(String(msg)),
		error: (msg) => errors.push(String(msg)),
	};
	globalThis.createBlob = (buf) => buf;
	globalThis.databases = {
		probe_state: {
			ProbeState: { delete: async () => {} },
			RenderExpectation: makeResourceBase(stores.renderExpectation),
		},
		coordination: {
			SharedBuffer: {
				primaryStore: {
					getUserSharedBuffer: (k, buf) => {
						if (!sabs.has(k)) sabs.set(k, buf);
						return sabs.get(k);
					},
					tryLock: () => true,
					unlock() {},
				},
			},
		},
		render_service: {
			Target: makeResourceBase(stores.target),
			QueueControl: makeResourceBase(new Map()),
			QueueStatus: makeResourceBase(new Map()),
		},
		render_schedule: { RenderSchedule: makeResourceBase(stores.renderSchedule) },
		page_cache: { PrerenderedPage: makeResourceBase(stores.prerenderedPage) },
	};

	({ config } = await import('../src/config.js'));
	({ RenderQueue } = await import('../src/resources/RenderQueue.js'));
	({ CacheKey } = await import('../src/util/cacheKey.js'));
	({ judgeStore, holdRetryWait, standAside, Population, population } = await import('../src/util/storeGate.js'));
	funnel = await import('../src/util/renderSchedule.js');
});

const defaults = {};
beforeEach(() => {
	for (const rows of Object.values(stores)) rows.clear();
	warns = [];
	errors = [];
	analytics = [];
	funnel.resetRenderQueueState();
	Object.assign(defaults, config.render.storeGate);
	population.contracts.clear();
});

afterEach(() => {
	Object.assign(config.render.storeGate, defaults);
});

const policy = (overrides = {}) => ({ ...config.render.storeGate, ...overrides });
const pageKey = (device) => CacheKey.toCacheKey({ url: A, deviceType: device });

const claim = () => {
	publishDueRows(funnel, stores.renderSchedule);
	return RenderQueue.claim({ limit: 10 });
};
const outcomes = () => analytics.filter((a) => a[1] === 'render' && a[2] === 'outcome').map((a) => [a[3], a[4]]);
const gateEmits = () =>
	analytics
		.filter((a) => a[1] === 'render_readiness' && ['held', 'would_hold', 'accepted', 'stood_aside'].includes(a[2]))
		.map((a) => [a[2], a[3], a[4]]);

const post = async (envelope, bodies = []) => {
	const meta = Buffer.from(JSON.stringify(envelope), 'utf8');
	const body = Buffer.concat([meta, ...bodies.map((b) => Buffer.from(b))]);
	const ctx = { headers: new Map([['x-metadata-size', String(meta.byteLength)]]) };
	return RenderQueue.processJobResult(body, ctx);
};
const postVariants = (variants) => {
	const bodies = [];
	const wire = variants.map(({ content, ...metadata }) => {
		if (content) bodies.push(content);
		return { ...metadata, contentLength: content ? Buffer.byteLength(content) : 0 };
	});
	return post({ id: A, url: A, deviceTypes: DEVICES, variants: wire }, bodies);
};

const HEALTHY = { 'product-links': 300, 'images': 200 };
// A page of `kb` kilobytes whose contract observed `learned`, with `unmet` clauses.
const rendered = (deviceType, { learned = HEALTHY, unmet = [], kb = 900 } = {}) => ({
	deviceType,
	statusCode: 200,
	outcome: 'rendered',
	isIndexable: true,
	headers: {},
	renderTime: 100,
	structuredOffers: null,
	readiness: { contract: 'product', satisfied: unmet.length === 0, unmet, learned, shortfalls: [], skipped: [] },
	content: `<html>${deviceType} ${'x'.repeat(kb * 1024)}</html>`,
});
const UNHYDRATED = { learned: { 'product-links': 0, 'images': 6 }, unmet: ['hydrated', 'rails-filled'], kb: 96 };

const seed = ({ renderInterval = 48 * HOUR, history = {}, changedAt } = {}) => {
	stores.target.set(A, { url: A, renderInterval });
	stores.renderSchedule.set(A, {
		nextRenderTime: 1,
		fromSitemap: true,
		effectiveInterval: renderInterval,
		...(changedAt ? { changedAt } : {}),
	});
	for (const device of DEVICES) {
		stores.prerenderedPage.set(pageKey(device), { statusCode: 200, content: 'old complete html' });
		stores.renderExpectation.set(pageKey(device), {
			counts: JSON.stringify(HEALTHY),
			consecutiveShortfalls: 0,
			bytes: 900 * 1024,
			...history,
		});
	}
};

// ───────────────────────────── the decision ─────────────────────────────

const history = (extra = {}) => ({ counts: HEALTHY, bytes: 900_000, holds: 0, heldSince: null, ...extra });

test('a collapse against the page history holds; drift between 10% and 50% does not', () => {
	const now = Date.now();
	const collapsed = judgeStore({ learned: { 'product-links': 0, 'images': 6 } }, history(), policy(), now);
	assert.equal(collapsed.hold, true);
	assert.deepEqual(
		collapsed.reasons.map((r) => r.name),
		['product-links', 'images']
	);
	// The shapes a normal day produces: rails that came back shorter, image counts that moved.
	const drift = judgeStore({ learned: { 'product-links': 36, 'images': 90 } }, history(), policy(), now);
	assert.equal(drift.hold, false, '12% and 45% of history are drift the warning reports, not a collapse');
});

test('a small count going to zero is the page changing, not a collapse', () => {
	const h = history({ counts: { 'rails': 3, 'members': 6, 'product-links': 300 } });
	const v = judgeStore({ learned: { 'rails': 0, 'members': 0, 'product-links': 280 } }, h, policy(), Date.now());
	assert.equal(v.hold, false, 'under collapseMinExpected (10)');
});

test('a page with no history is never held on a comparison, only on a gated clause', () => {
	const now = Date.now();
	assert.equal(judgeStore({ learned: { 'product-links': 0 }, bytes: 10 }, null, policy(), now).hold, false);
	const gated = judgeStore({ learned: {}, unmet: ['hydrated'] }, null, policy({ clauses: ['hydrated'] }), now);
	assert.equal(gated.hold, true, 'with no stored page the bot gets the origin, which beats an un-hydrated page');
	assert.deepEqual(gated.reasons, [{ kind: 'clause', name: 'hydrated' }]);
	assert.equal(
		judgeStore({ unmet: ['rails-filled'] }, null, policy({ clauses: ['hydrated'] }), now).hold,
		false,
		'only the clauses named'
	);
});

test('a page under bytesCollapseBelow of its last stored size holds; a legitimate swing does not', () => {
	const now = Date.now();
	// The broken renders measured 0.08-0.17x of the stored page; a build change moved fresh renders
	// 0.99-2.22x, so the reverse swing reaches 0.45x.
	assert.equal(judgeStore({ bytes: 96_000 }, history(), policy(), now).hold, true);
	assert.equal(judgeStore({ bytes: 405_000 }, history(), policy(), now).hold, false);
	assert.equal(judgeStore({ bytes: 96_000 }, history({ bytes: null }), policy(), now).hold, false, 'no size history');
});

test('acceptance needs BOTH the streak and the time: a count alone would let an outage through', () => {
	const now = Date.now();
	const broken = { learned: { 'product-links': 0 } };
	const early = judgeStore(broken, history({ holds: 5, heldSince: now - 2 * HOUR }), policy(), now);
	assert.equal(early.hold, true, 'five holds in two hours is an outage, not a redesign');
	const shortStreak = judgeStore(broken, history({ holds: 1, heldSince: now - 20 * HOUR }), policy(), now);
	assert.equal(shortStreak.hold, true);
	const persisted = judgeStore(broken, history({ holds: 3, heldSince: now - 13 * HOUR }), policy(), now);
	assert.equal(persisted.hold, false);
	assert.equal(persisted.accept, true);
});

test('hold retries double from two leases, land one at the acceptance mark, and never pass the cadence', () => {
	const now = Date.now();
	const lease = 10 * 60_000;
	const p = policy({ acceptAfterMs: 12 * HOUR });
	const waits = [1, 2, 3, 4, 5].map((holds) => holdRetryWait({ holds, heldSince: now }, 48 * HOUR, now, p, lease));
	assert.deepEqual(
		waits.map((w) => w / 60_000),
		[20, 40, 80, 160, 320]
	);
	const nearMark = holdRetryWait({ holds: 6, heldSince: now - 11 * HOUR }, 48 * HOUR, now, p, lease);
	assert.equal(nearMark, HOUR, 'one hour to the mark, not 640 minutes past it');
	const pastMark = holdRetryWait({ holds: 6, heldSince: now - 13 * HOUR }, 48 * HOUR, now, p, lease);
	assert.equal(pastMark, 2 * lease, 'past the mark the next render decides acceptance, soon');
	assert.equal(holdRetryWait({ holds: 5, heldSince: now }, HOUR, now, p, lease), HOUR, 'an hourly page');
});

// ───────────────────────────── on the result path ─────────────────────────────

test('hold: the broken device is not stored, its page and history are untouched, the URL renders again soon', async () => {
	config.render.storeGate.mode = 'hold';
	seed();
	await claim();
	const before = Date.now();
	await postVariants([rendered('desktop', UNHYDRATED), rendered('mobile')]);

	assert.equal(stores.prerenderedPage.get(pageKey('desktop')).content, 'old complete html', 'the good page stays');
	assert.notEqual(stores.prerenderedPage.get(pageKey('mobile')).content, 'old complete html', 'the sibling stored');

	const expectation = stores.renderExpectation.get(pageKey('desktop'));
	assert.deepEqual(JSON.parse(expectation.counts), HEALTHY, 'never learned from a render that was not stored');
	assert.equal(expectation.holds, 1);
	assert.ok(expectation.heldSince >= before);

	const schedule = stores.renderSchedule.get(A);
	const lease = config.queue.jobLeaseTime;
	assert.ok(schedule.nextRenderTime <= before + 2 * lease, 'two leases, not the 48h cadence');
	assert.ok(schedule.nextRenderTime >= before + 2 * lease - 60_000);
	assert.equal(stores.target.get(A).strikes, undefined, 'a hold is not a failure: no strike');
	assert.deepEqual(outcomes(), [['held', 'collapse']]);
	assert.deepEqual(gateEmits(), [['held', 'product', 'collapse']]);
	assert.equal(!!funnel.leaseInfo(A), false, 'the lease is released: the re-filed due time paces the retry');
	assert.ok(
		warns.some((w) => /\(desktop\): not stored — product-links 0 vs 300, images 6 vs 200/.test(w)),
		'says what failed and that the old page is kept'
	);
	assert.ok(
		warns.some((w) => /rendered fewer than this page last produced/.test(w)),
		'the shortfall warning still fires, so content-drop alerting reads the same'
	);
});

test('hold keeps the change mark: a page the probe found changed stays marked until a render stores', async () => {
	config.render.storeGate.mode = 'hold';
	const changedAt = Date.now() - 60 * 60_000;
	seed({ changedAt });
	await claim();
	await postVariants([rendered('desktop', UNHYDRATED), rendered('mobile', UNHYDRATED)]);
	assert.equal(stores.renderSchedule.get(A).changedAt, changedAt);
});

test('a gated clause holds a first render too, and starts a streak on a page with no history', async () => {
	config.render.storeGate.mode = 'hold';
	config.render.storeGate.clauses = ['hydrated'];
	seed();
	stores.renderExpectation.clear();
	await claim();
	await postVariants([rendered('desktop', UNHYDRATED), rendered('mobile')]);
	assert.equal(stores.prerenderedPage.get(pageKey('desktop')).content, 'old complete html');
	const row = stores.renderExpectation.get(pageKey('desktop'));
	assert.equal(row.holds, 1);
	assert.equal(row.counts, '{}', 'no counts invented for a page that never stored');
	assert.deepEqual(outcomes(), [['held', 'clause']]);
});

test('a shape held acceptAfter times over acceptAfterMs is stored as the new shape, and the history re-learns', async () => {
	config.render.storeGate.mode = 'hold';
	seed({ history: { holds: 3, heldSince: Date.now() - 13 * HOUR } });
	await claim();
	const redesigned = { learned: { 'product-links': 4, 'images': 180 }, kb: 850 };
	await postVariants([rendered('desktop', redesigned), rendered('mobile')]);

	assert.notEqual(stores.prerenderedPage.get(pageKey('desktop')).content, 'old complete html', 'stored');
	const row = stores.renderExpectation.get(pageKey('desktop'));
	assert.deepEqual(JSON.parse(row.counts), redesigned.learned, 're-learned from the accepted render');
	assert.equal(row.holds, 0, 'the streak is cleared');
	assert.equal(row.heldSince, null);
	assert.deepEqual(gateEmits(), [['accepted', 'product', 'collapse']]);
	assert.deepEqual(outcomes(), [['rendered', 'stored']]);
	assert.ok(stores.renderSchedule.get(A).nextRenderTime > Date.now() + 40 * HOUR, 'back on its cadence');
});

test('a render that passes clears the streak a transient outage left', async () => {
	config.render.storeGate.mode = 'hold';
	seed({ history: { holds: 2, heldSince: Date.now() - 3 * HOUR } });
	await claim();
	await postVariants([rendered('desktop'), rendered('mobile')]);
	for (const device of DEVICES) {
		const row = stores.renderExpectation.get(pageKey(device));
		assert.equal(row.holds, 0);
		assert.equal(row.bytes, Buffer.byteLength(rendered(device).content), 'and records the size it stored');
	}
	assert.deepEqual(outcomes(), [['rendered', 'stored']]);
});

test('a page that shrank to a fraction of its size holds though every observation looks normal', async () => {
	config.render.storeGate.mode = 'hold';
	seed();
	await claim();
	await postVariants([rendered('desktop', { kb: 60 }), rendered('mobile')]);
	assert.equal(stores.prerenderedPage.get(pageKey('desktop')).content, 'old complete html');
	assert.deepEqual(outcomes(), [['held', 'bytes']]);
});

test('a failed sibling takes the failure lane, and the held device still extends its streak', async () => {
	config.render.storeGate.mode = 'hold';
	seed();
	await claim();
	await postVariants([
		rendered('desktop', UNHYDRATED),
		{ deviceType: 'mobile', outcome: 'error', statusCode: 200, error: { name: 'Error', message: 'boom' } },
	]);
	assert.equal(stores.prerenderedPage.get(pageKey('desktop')).content, 'old complete html');
	assert.equal(stores.renderExpectation.get(pageKey('desktop')).holds, 1);
	assert.equal(stores.target.get(A).strikes, 1, 'the failure strikes, as it always did');
	assert.deepEqual(outcomes(), [['failed', 'unknown']]);
});

test('report: stores as before and says what it would have held', async () => {
	config.render.storeGate.mode = 'report';
	seed();
	await claim();
	await postVariants([rendered('desktop', UNHYDRATED), rendered('mobile')]);
	assert.notEqual(stores.prerenderedPage.get(pageKey('desktop')).content, 'old complete html', 'stored');
	assert.deepEqual(gateEmits(), [['would_hold', 'product', 'collapse']]);
	assert.ok(warns.some((w) => /\(desktop\): store gate would hold this render \(product-links 0 vs 300/.test(w)));
	assert.equal(stores.renderExpectation.get(pageKey('desktop')).holds, undefined, 'no streak in report mode');
	assert.deepEqual(outcomes(), [['rendered', 'stored']]);
});

test('off: the old path, with no size history written', async () => {
	config.render.storeGate.mode = 'off';
	seed();
	stores.renderExpectation.clear();
	await claim();
	await postVariants([rendered('desktop', UNHYDRATED), rendered('mobile')]);
	assert.notEqual(stores.prerenderedPage.get(pageKey('desktop')).content, 'old complete html');
	assert.deepEqual(gateEmits(), []);
	assert.equal(stores.renderExpectation.get(pageKey('desktop')).bytes, undefined);
});

// ───────────────────────────── a template change, not a bad render ─────────────────────────────

const WINDOW = { standAsideShare: 0.5, standAsideWindow: 10 };

test('a criterion failing on half a full window is stood aside, and re-arms under a quarter', () => {
	const p = new Population();
	for (let i = 0; i < 6; i++) p.note('product', [], WINDOW);
	for (let i = 0; i < 4; i++) assert.deepEqual(p.note('product', ['carousel-items'], WINDOW), []);
	assert.equal(p.standing('product').size, 0, '4 of 10 is a bad stretch, not the template');
	const tripped = p.note('product', ['carousel-items'], WINDOW);
	assert.deepEqual(
		tripped.map((e) => [e.name, e.state]),
		[['carousel-items', 'stood-aside']]
	);
	assert.ok(p.standing('product').has('carousel-items'));
	assert.equal(p.standing('catalog').size, 0, 'per page type');
	const events = [];
	for (let i = 0; i < 10; i++) events.push(...p.note('product', [], WINDOW));
	assert.deepEqual(
		events.map((e) => [e.name, e.state]),
		[['carousel-items', 're-armed']]
	);
	assert.equal(p.standing('product').size, 0);
});

test('nothing is stood aside before the window is full, nor when standAsideShare is 0', () => {
	const p = new Population();
	for (let i = 0; i < 9; i++) assert.deepEqual(p.note('product', ['images'], WINDOW), []);
	const off = new Population();
	for (let i = 0; i < 20; i++) off.note('product', ['images'], { ...WINDOW, standAsideShare: 0 });
	assert.equal(off.standing('product').size, 0);
});

test('standing aside one criterion stores a render that failed only on it, and re-learns its history', () => {
	const now = Date.now();
	const judged = judgeStore(
		{ learned: { 'carousel-items': 0, 'product-links': 290 } },
		history({ counts: { 'carousel-items': 90, 'product-links': 300 } }),
		policy(),
		now
	);
	assert.equal(judged.hold, true);
	const aside = standAside(judged, new Set(['carousel-items']));
	assert.equal(aside.hold, false);
	assert.equal(aside.relearn, true);
	assert.deepEqual(
		aside.stoodAside.map((r) => r.name),
		['carousel-items']
	);
	const mixed = standAside(
		judgeStore(
			{ learned: { 'carousel-items': 0, 'product-links': 2 } },
			history({ counts: { 'carousel-items': 90, 'product-links': 300 } }),
			policy(),
			now
		),
		new Set(['carousel-items'])
	);
	assert.equal(mixed.hold, true, 'a render that also lost its product links is still held');
	assert.deepEqual(
		mixed.reasons.map((r) => r.name),
		['product-links']
	);
});

test('a template change on every render of a page type: stored and re-learned, with one error line', async () => {
	config.render.storeGate.mode = 'hold';
	Object.assign(config.render.storeGate, WINDOW);
	seed({ history: { counts: JSON.stringify({ ...HEALTHY, 'carousel-items': 90 }) } });
	// Eight renders of the type before this one already lost the rails' items: a renamed class.
	for (let i = 0; i < 8; i++) population.note('product', ['carousel-items'], config.render.storeGate);
	await claim();
	const renamed = { learned: { ...HEALTHY, 'carousel-items': 0 } };
	await postVariants([rendered('desktop', renamed), rendered('mobile', renamed)]);

	for (const device of DEVICES) {
		assert.notEqual(stores.prerenderedPage.get(pageKey(device)).content, 'old complete html', `${device} stored`);
		const row = stores.renderExpectation.get(pageKey(device));
		assert.equal(JSON.parse(row.counts)['carousel-items'], 0, 're-learned: the next render compares to the new shape');
	}
	assert.equal(errors.filter((e) => /store gate standing aside "carousel-items" on product/.test(e)).length, 1);
	assert.deepEqual(gateEmits(), [
		['stood_aside', 'product', 'collapse'],
		['stood_aside', 'product', 'collapse'],
	]);
	assert.deepEqual(outcomes(), [['rendered', 'stored']]);
});
