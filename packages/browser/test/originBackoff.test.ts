import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import RenderWorker, { originDocumentMs, originServedDocument } from '../dist/Worker.js';
import RenderJob from '../dist/RenderJob.js';
import { resolveSettings, settings } from '../dist/settings.js';
import {
	OriginBackoff,
	originVerdict,
	resetOriginBackoff,
	getOriginBackoff,
	slowDocumentMs,
	FAILED_JOB_HOLD_SEED_MS,
} from '../dist/OriginBackoff.js';
import { JobDocumentCache } from '../dist/documentReuse.js';
import { markRenderPhase } from '../dist/util/renderPhase.js';
import logger from '../dist/util/Logger.js';

/**
 * OriginBackoff.ts: a worker renders on fewer slots while the origin fails most of its navigations, and
 * ramps back once it answers. Pinned here: what counts as a failed navigation, the curve (halve, hold on a
 * thin failing sample, recover by steps, never under one slot), that the claim size follows the slots, the
 * settings validation, and that a real worker run actually starts fewer renders at once.
 */

const WINDOW = 60_000;

const configure = (originBackoff: Record<string, unknown> = {}, config: Record<string, unknown> = {}) =>
	resolveSettings({ harper: {}, originBackoff, config }, { requireHarper: false });

beforeEach(() => configure());

/** A backoff on a clock the test moves by hand. */
const clocked = () => {
	let now = 1_000_000;
	const backoff = new OriginBackoff(() => now);
	return { backoff, advance: (ms: number) => (now += ms) };
};

const navigations = (backoff: OriginBackoff, { answered = 0, slow = 0, failed = 0 }) => {
	for (let i = 0; i < answered; i++) backoff.record('answered');
	for (let i = 0; i < slow; i++) backoff.record('slow');
	for (let i = 0; i < failed; i++) backoff.record('failed');
};

test('a failed navigation is one the document never arrived for, or arrived 408, 429 or 5xx', () => {
	const timeout = markRenderPhase(new Error('Navigation timeout of 12000 ms exceeded'), 'navigation');
	const refused = markRenderPhase(new Error('net::ERR_CONNECTION_REFUSED at https://www.example.com/'), 'navigation');
	const loop = markRenderPhase(new Error('net::ERR_TOO_MANY_REDIRECTS at https://www.example.com/'), 'navigation');
	assert.equal(originVerdict(timeout, undefined), 'failed');
	assert.equal(originVerdict(refused, undefined), 'failed');
	assert.equal(originVerdict(loop, undefined), 'answered', 'a redirect loop is the origin answering');
	for (const status of [500, 502, 503, 504, 408, 429]) assert.equal(originVerdict(undefined, status), 'failed');
	for (const status of [200, 301, 404, 410, 403]) assert.equal(originVerdict(undefined, status), 'answered');
	// A settle-phase timeout on a page whose document arrived 200: the origin answered.
	assert.equal(originVerdict(new Error('Waiting failed: 8000ms exceeded'), 200), 'answered');
	// A navigation that threw AFTER its document arrived with a status: the status decides. The renderer
	// aborts its own navigation signal on a 4xx document, and a 404 is not the origin failing.
	assert.equal(originVerdict(markRenderPhase(new Error('aborted'), 'navigation'), 404), 'answered');
	assert.equal(originVerdict(markRenderPhase(new Error('aborted'), 'navigation'), 503), 'failed');
	// No navigation result at all (no page, a protocol fault): nothing to say about the origin.
	assert.equal(originVerdict(new Error('Target closed'), undefined), null);
});

test('a failing window halves the slots, down to one, and a healthy one adds a quarter back', () => {
	const { backoff, advance } = clocked();
	assert.equal(backoff.slots(8), 8);

	const shares: number[] = [];
	for (let w = 0; w < 5; w++) {
		navigations(backoff, { failed: 12 });
		advance(WINDOW);
		shares.push(backoff.slots(8));
	}
	assert.deepEqual(shares, [4, 2, 1, 1, 1], 'halved each failing window, never under one slot');
	assert.equal(backoff.claimLimit(8), 1, 'and the claim size follows');

	const recovery: number[] = [];
	for (let w = 0; w < 5; w++) {
		navigations(backoff, { answered: 3 });
		advance(WINDOW);
		recovery.push(backoff.slots(8));
	}
	assert.deepEqual(recovery, [2, 4, 6, 8, 8], 'a quarter of the concurrency back per healthy window');
});

test('a thin sample that is still failing HOLDS, and too few failures among answers never cut', () => {
	const { backoff, advance } = clocked();
	navigations(backoff, { failed: 12 });
	advance(WINDOW);
	assert.equal(backoff.slots(8), 4);
	// Down to fewer slots, the worker sees fewer navigations: 4 of 4 failing is under minNavigations (10)
	// but is no reason to ramp back up.
	navigations(backoff, { failed: 4 });
	advance(WINDOW);
	assert.equal(backoff.slots(8), 4, 'held');

	const fresh = clocked();
	navigations(fresh.backoff, { answered: 60, failed: 40 });
	fresh.advance(WINDOW);
	assert.equal(fresh.backoff.slots(8), 8, '40% failing is a few broken pages, not an origin in distress');
});

test('windows that pass with nothing in them count as healthy, so an idle worker recovers', () => {
	const { backoff, advance } = clocked();
	navigations(backoff, { failed: 12 });
	advance(WINDOW);
	navigations(backoff, { failed: 12 });
	advance(WINDOW);
	assert.equal(backoff.slots(8), 2);
	advance(3 * WINDOW);
	assert.equal(backoff.slots(8), 8, 'two quiet windows after the last judged one');
});

test('a clock reading that is not a number restarts the window instead of poisoning it', () => {
	let now: number = 1_000_000;
	const backoff = new OriginBackoff(() => now);
	navigations(backoff, { failed: 12 });
	now = Number.NaN;
	assert.equal(backoff.slots(8), 8, 'nothing judged on a NaN reading');
	now = 2_000_000;
	navigations(backoff, { failed: 12 }); // restarts the window at this reading
	now += WINDOW;
	assert.equal(backoff.slots(8), 4, 'the next whole window is judged as usual');
});

test('off: the configured concurrency and claim size, whatever the origin does', () => {
	configure({ enabled: false });
	const { backoff, advance } = clocked();
	navigations(backoff, { failed: 50 });
	advance(WINDOW);
	assert.equal(backoff.slots(8), 8);
	assert.equal(backoff.claimLimit(8), 8);
});

test('settings: defaults, overrides, and a value that would misbehave refused at startup', () => {
	assert.deepEqual(settings.originBackoff, {
		enabled: true,
		windowMs: 60_000,
		minNavigations: 10,
		failureShare: 0.5,
		recoverStep: 0.25,
		slowMs: null,
	});
	configure({ failureShare: 0.8 });
	assert.equal(settings.originBackoff.failureShare, 0.8);
	assert.equal(settings.originBackoff.windowMs, 60_000, 'the rest keep their defaults');
	assert.throws(() => configure({ failureShare: 0 }), /failureShare/);
	assert.throws(() => configure({ recoverStep: 1.5 }), /recoverStep/);
	assert.throws(() => configure({ windowMs: 10 }), /windowMs/);
	assert.throws(() => configure({ minNavigations: 0 }), /minNavigations/);
	assert.throws(() => configure({ slowMs: -1 }), /slowMs/);
	assert.throws(() => configure({ slowMs: Number.NaN }), /slowMs/);
});

// ── slow documents ───────────────────────────────────────────────────────────────────────────────────

test('a document that took slowMs or longer is slow; a distress status is still a failure, however fast', () => {
	configure({ slowMs: 6000 });
	assert.equal(originVerdict(undefined, 200, 6000), 'slow');
	assert.equal(originVerdict(undefined, 200, 5999), 'answered');
	assert.equal(originVerdict(undefined, 404, 9000), 'slow', 'a slow 404 is still a slow origin');
	assert.equal(originVerdict(undefined, 503, 50), 'failed');
	assert.equal(originVerdict(undefined, 200, undefined), 'answered', 'no document time: nothing to judge');
	// A navigation timeout has no status and no document: a failure, as before.
	const timeout = markRenderPhase(new Error('Navigation timeout of 12000 ms exceeded'), 'navigation');
	assert.equal(originVerdict(timeout, undefined, 12_000), 'failed');

	configure({ slowMs: 0 });
	assert.equal(originVerdict(undefined, 200, 60_000), 'answered', 'slowMs 0: no navigation is slow');
});

test('slowMs defaults to half the longest wait for a document: the navigation cap, else the render budget', () => {
	configure();
	assert.equal(slowDocumentMs(), 10_000, 'no navigation cap: half the 20 s render budget');
	configure({}, { navigation: { navigationTimeoutMs: 12_000 } });
	assert.equal(slowDocumentMs(), 6000, 'a 12 s navigation cap: 6 s');
	assert.equal(originVerdict(undefined, 200, 6500), 'slow');
	configure({ slowMs: 8000 }, { navigation: { navigationTimeoutMs: 12_000 } });
	assert.equal(slowDocumentMs(), 8000, 'set explicitly, it wins');
});

test('slow navigations count with failed ones: a window mostly slow halves the slots, a few slow ones do not', () => {
	const { backoff, advance } = clocked();
	navigations(backoff, { answered: 4, slow: 6 });
	advance(WINDOW);
	assert.equal(backoff.slots(8), 4, '6 slow of 10');

	navigations(backoff, { answered: 5, slow: 3, failed: 2 });
	advance(WINDOW);
	assert.equal(backoff.slots(8), 2, 'slow and failed together: 5 of 10');

	const fresh = clocked();
	navigations(fresh.backoff, { answered: 70, slow: 30 });
	fresh.advance(WINDOW);
	assert.equal(fresh.backoff.slots(8), 8, 'a slow tail is not an origin in distress');
});

test("the origin's document time: the prefetch's fetch, else the navigation's; a reused document is not judged on its own", () => {
	const job = (deviceType: string) =>
		new RenderJob({
			id: `https://www.example.com/p/1|${deviceType}`,
			url: 'https://www.example.com/p/1',
			expiresAt: Date.now() + 600_000,
			deviceType,
			callbackOrigin: 'http://127.0.0.1:1',
			isFromSitemap: false,
		});
	const desktop = job('desktop');
	desktop.attemptStarted();
	desktop.latestAttempt!.timings = { navTtfb: 4 };
	const mobile = job('mobile');
	mobile.attemptStarted();
	mobile.latestAttempt!.timings = { navTtfb: 3 };

	// Nothing cached: the navigation fetched the document, and its time to headers is the origin's.
	assert.equal(originDocumentMs(desktop), 4);
	assert.equal(originServedDocument(desktop), true);

	// The desktop document was prefetched in 7.2 s and replayed to both devices: the replay took 4 ms, the
	// origin 7.2 s. Mobile reused it, so it carries desktop's verdict instead of judging a 3 ms replay.
	const cache = new JobDocumentCache();
	cache.prefetchMs = 7200;
	cache.prefetchedBy.push('desktop', 'mobile');
	cache.reusedBy.push('mobile');
	desktop.documentCache = cache;
	mobile.documentCache = cache;
	assert.equal(originDocumentMs(desktop), 7200);
	assert.equal(originServedDocument(desktop), true);
	assert.equal(originServedDocument(mobile), false);
});

// ── a real worker run ────────────────────────────────────────────────────────────────────────────────

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const stubBrowser = () => ({
	jobRefs: 0,
	activePages: 0,
	totalOpenedPages: 0,
	closing: false,
	getPage: async () => ({ isClosed: () => false }),
	closePage: async () => {},
	close: async () => {},
});

async function* jobsOf(list: RenderJob[]) {
	for (const job of list) yield job;
}

test('a worker whose navigations are failing starts fewer renders at once, then ramps back as they answer', async (t) => {
	// A short window, so the run is quick: each render takes 40 ms, a window is 100 ms.
	configure({ windowMs: 1000, minNavigations: 4 });
	let now = 0;
	const backoff = resetOriginBackoff(() => now);
	// A healthy job here takes about 40 ms, so a failed one is held that long rather than the 2 s seed.
	backoff.healthyJobMs = 40;
	t.after(() => resetOriginBackoff());
	// Every failed render logs an error and every cut a warning; the assertions are about slots.
	t.mock.method(logger, 'error', () => {});
	t.mock.method(logger, 'warn', () => {});

	let inFlight = 0;
	const peaks: number[] = [];
	let failing = true;
	const worker = new RenderWorker({
		maxConcurrency: 4,
		rps: 10_000,
		renderer: (async (_page: unknown, job: RenderJob) => {
			inFlight++;
			peaks.push(inFlight);
			await sleep(40);
			inFlight--;
			if (failing) throw markRenderPhase(new Error('Navigation timeout of 12000 ms exceeded'), 'navigation');
			job.httpResponse = { statusCode: 200, headers: {} };
			return '<html>ok</html>';
		}) as never,
	});
	worker.browser = stubBrowser() as never;
	// Where the results are posted: a queue that takes them and says nothing.
	const queue = http.createServer((req, res) => {
		req.resume();
		req.on('end', () => {
			res.writeHead(204);
			res.end();
		});
	});
	await new Promise<void>((r) => queue.listen(0, '127.0.0.1', r));
	t.after(() => new Promise<void>((r) => queue.close(() => r())));
	const callbackOrigin = `http://127.0.0.1:${(queue.address() as AddressInfo).port}`;

	const job = (n: number) =>
		new RenderJob({
			id: `https://www.example.com/p/${n}|desktop`,
			url: `https://www.example.com/p/${n}`,
			expiresAt: Date.now() + 600_000,
			deviceType: 'desktop',
			callbackOrigin,
			isFromSitemap: false,
		});

	try {
		// Full concurrency, all failing: the first window's 8 failures cut the slots to 2 of 4.
		await worker.run(jobsOf(Array.from({ length: 8 }, (_, i) => job(i))));
		await Promise.allSettled([...worker.inflight]);
		assert.equal(Math.max(...peaks), 4, 'started at the configured concurrency');
		now += 1000;
		assert.equal(backoff.slots(4), 2);

		peaks.length = 0;
		await worker.run(jobsOf(Array.from({ length: 8 }, (_, i) => job(100 + i))));
		await Promise.allSettled([...worker.inflight]);
		assert.equal(Math.max(...peaks), 2, 'never more than the cut-down slots at once');

		now += 1000;
		assert.equal(backoff.slots(4), 1, 'a second failing window halves again');

		// The origin answers again: one slot while the healthy window runs, then a quarter of 4 back.
		failing = false;
		peaks.length = 0;
		await worker.run(jobsOf(Array.from({ length: 8 }, (_, i) => job(200 + i))));
		await Promise.allSettled([...worker.inflight]);
		assert.equal(Math.max(...peaks), 1);
		now += 1000;
		assert.equal(backoff.slots(4), 2, 'ramping back, not snapping back');
		assert.equal(getOriginBackoff(), backoff, 'the one the claim loop reads too');
	} finally {
		await worker.destroy();
	}
});

test('a worker whose documents come back slow renders on fewer slots, and fetches each document once while it does', async (t) => {
	// Prefetch on, slow at 200 ms, a 1 s window of at least 4 navigations.
	configure(
		{ windowMs: 1000, minNavigations: 4, slowMs: 200 },
		{ documentReuse: { prefetch: { enabled: true, depth: 2 } } }
	);
	let now = 0;
	const backoff = resetOriginBackoff(() => now);
	t.after(() => resetOriginBackoff());
	t.mock.method(logger, 'warn', () => {});

	// The origin: every document request it gets, which here are the worker's prefetches (the stub renderer
	// fetches nothing).
	let prefetches = 0;
	const origin = http.createServer((req, res) => {
		prefetches++;
		res.writeHead(200, { 'content-type': 'text/html' });
		res.end(`<html>${req.url}</html>`);
	});
	await new Promise<void>((r) => origin.listen(0, '127.0.0.1', r));
	t.after(() => new Promise<void>((r) => origin.close(() => r())));
	const base = `http://127.0.0.1:${(origin.address() as AddressInfo).port}`;
	const queue = http.createServer((req, res) => {
		req.resume();
		req.on('end', () => {
			res.writeHead(204);
			res.end();
		});
	});
	await new Promise<void>((r) => queue.listen(0, '127.0.0.1', r));
	t.after(() => new Promise<void>((r) => queue.close(() => r())));
	const callbackOrigin = `http://127.0.0.1:${(queue.address() as AddressInfo).port}`;

	let inFlight = 0;
	const peaks: number[] = [];
	const worker = new RenderWorker({
		maxConcurrency: 4,
		rps: 10_000,
		// The document arrives 200, after 350 ms: what the renderer records as the navigation's time to headers.
		renderer: (async (_page: unknown, job: RenderJob) => {
			inFlight++;
			peaks.push(inFlight);
			await sleep(20);
			inFlight--;
			job.latestAttempt!.timings = { navTtfb: 350 };
			job.httpResponse = { statusCode: 200, headers: {} };
			return '<html>ok</html>';
		}) as never,
	});
	worker.browser = stubBrowser() as never;
	const stats = () => (worker as unknown as { stats: { prefetchHeld: number; originSlow: number } }).stats;
	const job = (n: number) =>
		new RenderJob({
			id: `${base}/p/${n}|desktop`,
			url: `${base}/p/${n}`,
			expiresAt: Date.now() + 600_000,
			deviceType: 'desktop',
			callbackOrigin,
			isFromSitemap: false,
		});

	try {
		await worker.run(jobsOf(Array.from({ length: 8 }, (_, i) => job(i))));
		await Promise.allSettled([...worker.inflight]);
		assert.equal(Math.max(...peaks), 4, 'full concurrency until a window is judged');
		assert.equal(stats().originSlow, 8);
		assert.equal(prefetches, 8, 'every job prefetched its document while the origin was trusted');
		now += 1000;
		assert.equal(backoff.slots(4), 2, 'a window of slow documents halves the slots');

		peaks.length = 0;
		prefetches = 0;
		await worker.run(jobsOf(Array.from({ length: 8 }, (_, i) => job(100 + i))));
		await Promise.allSettled([...worker.inflight]);
		assert.equal(Math.max(...peaks), 2);
		assert.equal(prefetches, 0, 'no prefetch while backing off: the render fetches its own document, once');
		assert.equal(stats().prefetchHeld, 8);
	} finally {
		await worker.destroy();
	}
});

// ── a failed job holds its slot ──────────────────────────────────────────────────────────────────────

test('a job the origin failed holds its slot as long as a healthy job takes; slow, unjudged and healthy ones do not', () => {
	const { backoff } = clocked();
	assert.equal(backoff.holdFor(40, ['failed']), FAILED_JOB_HOLD_SEED_MS - 40, 'before any healthy job: the seed');
	assert.equal(backoff.holdFor(4000, ['answered', null]), 0, 'a healthy job is never held');
	assert.equal(backoff.healthyJobMs, 4000, 'and the first sets the average');
	backoff.holdFor(5000, ['answered']);
	assert.equal(backoff.healthyJobMs, 4100, 'a moving average: about the last ten jobs');
	assert.equal(backoff.holdFor(100, ['failed', 'failed']), 4000, 'held until it has taken as long');
	assert.equal(backoff.holdFor(100, ['answered', 'failed']), 4000, 'one failed variant is enough');
	assert.equal(backoff.holdFor(9000, ['failed']), 0, 'a failure that already took longer is not held');
	assert.equal(backoff.holdFor(7000, ['slow', 'answered']), 0, 'a slow job already took long');
	assert.equal(backoff.healthyJobMs, 4100, 'and does not move the healthy average');
	assert.equal(backoff.holdFor(5, [null]), 0, 'a job that never reached the origin says nothing');
	assert.equal(backoff.holdFor(Number.NaN, ['failed']), 0);

	configure({ enabled: false });
	assert.equal(clocked().backoff.holdFor(10, ['failed']), 0, 'off: never held');
});

test('against an origin failing at once, a worker asks it no more often than when healthy', async (t) => {
	// A window long enough that no cut happens here: this is the hold alone, at full concurrency.
	configure({ windowMs: 600_000 });
	resetOriginBackoff();
	t.after(() => resetOriginBackoff());
	t.mock.method(logger, 'error', () => {});

	const queue = http.createServer((req, res) => {
		req.resume();
		req.on('end', () => {
			res.writeHead(204);
			res.end();
		});
	});
	await new Promise<void>((r) => queue.listen(0, '127.0.0.1', r));
	t.after(() => new Promise<void>((r) => queue.close(() => r())));
	const callbackOrigin = `http://127.0.0.1:${(queue.address() as AddressInfo).port}`;

	let failing = false;
	const starts: number[] = [];
	const worker = new RenderWorker({
		maxConcurrency: 2,
		rps: 10_000,
		renderer: (async (_page: unknown, job: RenderJob) => {
			starts.push(Date.now());
			if (failing) {
				job.httpResponse = { statusCode: 503, headers: {} };
				throw markRenderPhase(new Error('the origin answered 503'), 'navigation');
			}
			await sleep(60);
			job.httpResponse = { statusCode: 200, headers: {} };
			return '<html>ok</html>';
		}) as never,
	});
	worker.browser = stubBrowser() as never;
	const stats = () => (worker as unknown as { stats: { failedJobsHeld: number } }).stats;
	const job = (n: number) =>
		new RenderJob({
			id: `https://www.example.com/p/${n}|desktop`,
			url: `https://www.example.com/p/${n}`,
			expiresAt: Date.now() + 600_000,
			deviceType: 'desktop',
			callbackOrigin,
			isFromSitemap: false,
		});

	try {
		const healthyStart = Date.now();
		await worker.run(jobsOf(Array.from({ length: 10 }, (_, i) => job(i))));
		await Promise.allSettled([...worker.inflight]);
		const healthyMs = Date.now() - healthyStart;

		failing = true;
		starts.length = 0;
		const failingStart = Date.now();
		await worker.run(jobsOf(Array.from({ length: 10 }, (_, i) => job(100 + i))));
		await Promise.allSettled([...worker.inflight]);
		const failingMs = Date.now() - failingStart;

		assert.equal(stats().failedJobsHeld, 10);
		// Ten jobs on two slots: healthy, five rounds of ~60 ms. Failing at once, unheld, they would all be done
		// in a few ms; held, they take about as long as the healthy ones did.
		assert.ok(failingMs >= healthyMs * 0.7, `failing run ${failingMs} ms vs healthy ${healthyMs} ms`);
	} finally {
		await worker.destroy();
	}
});

test('while backing off, a job whose first device the origin failed does not ask for the next; healthy, it does', async (t) => {
	configure({ windowMs: 600_000 });
	const backoff = resetOriginBackoff();
	backoff.healthyJobMs = 1; // no hold here: this is about the variants
	t.after(() => resetOriginBackoff());
	t.mock.method(logger, 'error', () => {});

	const posted: Array<{ variants: Array<{ deviceType: string }> }> = [];
	const queue = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on('data', (c) => chunks.push(c));
		req.on('end', () => {
			const body = Buffer.concat(chunks);
			const metadataSize = parseInt(String(req.headers['x-metadata-size']));
			posted.push(JSON.parse(body.subarray(0, metadataSize).toString('utf8')));
			res.writeHead(204);
			res.end();
		});
	});
	await new Promise<void>((r) => queue.listen(0, '127.0.0.1', r));
	t.after(() => new Promise<void>((r) => queue.close(() => r())));
	const callbackOrigin = `http://127.0.0.1:${(queue.address() as AddressInfo).port}`;

	const rendered: string[] = [];
	const worker = new RenderWorker({
		maxConcurrency: 1,
		rps: 10_000,
		renderer: (async (_page: unknown, job: RenderJob) => {
			rendered.push(job.deviceType);
			job.httpResponse = { statusCode: 503, headers: {} };
			throw markRenderPhase(new Error('the origin answered 503'), 'navigation');
		}) as never,
	});
	worker.browser = stubBrowser() as never;
	const job = () =>
		new RenderJob({
			id: 'https://www.example.com/p/1',
			url: 'https://www.example.com/p/1',
			expiresAt: Date.now() + 600_000,
			deviceType: 'desktop',
			deviceTypes: ['desktop', 'mobile'],
			callbackOrigin,
			isFromSitemap: false,
		});
	const stats = () => (worker as unknown as { stats: { variantsSkippedOrigin: number } }).stats;

	try {
		await worker.render(job());
		assert.deepEqual(rendered, ['desktop', 'mobile'], 'healthy: a failed document is a one-off, every device renders');

		backoff.share = 0.5; // backing off
		rendered.length = 0;
		posted.length = 0;
		await worker.render(job());
		assert.deepEqual(rendered, ['desktop'], 'the origin is not asked again for mobile');
		assert.equal(stats().variantsSkippedOrigin, 1);
		assert.deepEqual(
			posted[0].variants.map((v) => v.deviceType),
			['desktop'],
			'mobile is left out of the result, and the plugin fails it as not attempted'
		);
	} finally {
		await worker.destroy();
	}
});

test("a device answered with another device's document carries that document's verdict", async (t) => {
	configure({ windowMs: 600_000, slowMs: 200 }, { documentReuse: { enabled: true } });
	resetOriginBackoff();
	t.after(() => resetOriginBackoff());
	const queue = http.createServer((req, res) => {
		req.resume();
		req.on('end', () => {
			res.writeHead(204);
			res.end();
		});
	});
	await new Promise<void>((r) => queue.listen(0, '127.0.0.1', r));
	t.after(() => new Promise<void>((r) => queue.close(() => r())));
	const callbackOrigin = `http://127.0.0.1:${(queue.address() as AddressInfo).port}`;

	const worker = new RenderWorker({
		maxConcurrency: 1,
		rps: 10_000,
		// Desktop fetches its document in 350 ms (slow at 200); mobile is answered with it, a 3 ms replay.
		renderer: (async (_page: unknown, job: RenderJob) => {
			if (job.deviceType === 'mobile') {
				job.documentCache!.reusedBy.push('mobile');
				job.latestAttempt!.timings = { navTtfb: 3 };
			} else {
				job.latestAttempt!.timings = { navTtfb: 350 };
			}
			job.httpResponse = { statusCode: 200, headers: {} };
			return '<html>ok</html>';
		}) as never,
	});
	worker.browser = stubBrowser() as never;
	const stats = () => (worker as unknown as { stats: { originSlow: number; originAnswered: number } }).stats;
	try {
		await worker.render(
			new RenderJob({
				id: 'https://www.example.com/p/1',
				url: 'https://www.example.com/p/1',
				expiresAt: Date.now() + 600_000,
				deviceType: 'desktop',
				deviceTypes: ['desktop', 'mobile'],
				callbackOrigin,
				isFromSitemap: false,
			})
		);
		assert.equal(stats().originSlow, 2, 'both devices count the slow document');
		assert.equal(stats().originAnswered, 0, 'the replay is not judged as a fast answer');
	} finally {
		await worker.destroy();
	}
});
