import { setTimeout as sleep } from 'node:timers/promises';
import { CacheKey, MAX_KEY_BYTES } from '../util/cacheKey.js';
import { getBotName, botMayDiscover, botCountsAsDemand } from '../util/userAgent.js';
import { isPrerenderCandidate } from '../util/indexSignals.js';
import { canonicalizeUrl } from '../util/url.js';
import { config } from '../config.js';
import { sanitizeDeviceType } from '../util/device_type.js';
import { admitTarget, resolveForwardedRequest } from '../util/ingress.js';
import {
	classifyPath,
	isForwardedMode,
	resolveEffectiveInterval,
	routeScopeForEntry,
	PRERENDER,
} from '../util/routeClass.js';
import { Target } from '../resources/Target.js';
import { QueueState } from '../resources/QueueState.js';
import { fetchOriginResource, isOriginDeadline, isOriginFetchFailure } from '../util/upstream.js';
import { PrerenderedPage } from '../resources/PrerenderedPage.js';
import { resolveServingPolicy, pollForFreshRender } from '../util/renderNow.js';
import { resolveServeStatus } from '../util/pageFreshness.js';
import { resolveVerification } from '../util/pageVerification.js';

// The "no verification was consulted" pair, so the gated branch and the disabled path agree by
// construction rather than by two places remembering to spell NaN the same way.
const NO_VERIFICATION = Object.freeze({ verifiedAtMs: NaN, basisAtMs: NaN });
import { resolveInvalidation } from '../util/invalidation.js';
import { maybeAccelerateHeal } from '../util/invalidationReenqueue.js';
import { epochMsOf } from '../util/time.js';
import { fileDueNow } from '../util/renderSchedule.js';
import { recordCrawl, recordMissBreadth } from '../util/crawlStats.js';
import { metrics } from '../metrics.js';
import { recordVisit } from '../util/visitFilter.js';
import { materializeCachedBody } from '../util/cachedBody.js';
import { captureForRawCache, rawCachePolicy, rawKeyOf, readRawPage } from '../util/rawCache.js';
import { tapOriginCanonical, tapsOriginCanonical } from '../util/originCanonical.js';
import { considerServeCheck } from '../util/serveCheck.js';
import {
	afterNegativeProxy,
	answerFromNegativeCache,
	negativeCachePolicy,
	negativeKeyOf,
} from '../util/negativeCache.js';
import { isGoneSuppressed, maybeReopenGone, REOPEN_SELECT } from '../util/goneReopen.js';
import { rescueFromOwner } from '../util/peerRescue.js';
import { evaluateEntityGate } from '../util/entityGate.js';
import { entityServeApplies, resolveEntityServe } from '../util/entityServe.js';
import { sampleRequest } from '../util/sampling.js';
import { countServe } from '../util/health.js';
import { deliverResource } from './response.js';

export async function handleBotRequest(request) {
	request.handlerPath = 'p';
	const startedAt = performance.now();
	// Set once the request is resolved, so a failure past that point is still offered to the samplers.
	let sampleInfo = null;
	let sampleUrl = null;
	// What the health line counts (util/health.js), whichever way the request ends: the resource it
	// resolved to, the response sent, and whether this handler failed.
	let resolved = null;
	let sent = null;
	let failed = false;
	let originUnreachable = false;
	let originDeadline = false;

	try {
		const target = resolveBotTarget(request);
		if (!target) {
			sent = { headers: {}, status: 400 };
			return sent;
		}
		const { url, cacheUrl, deviceType, routeClass, route } = target;

		request.botName = getBotName(request.headers);
		const recordBots = config.analytics.enabled && (request.botName !== 'other' || config.analytics.recordUnmatched);
		if (recordBots) {
			metrics.botRequest(url.hostname, request.botName, deviceType);
			// Crawl breadth (distinct URLs per bot per day): one hash + one byte max into a
			// per-thread HLL sketch — see util/crawlStats.js for the cost/loss model.
			recordCrawl(request.botName, cacheUrl);
		}

		// Debug/observability info surfaced as x-harper-* response headers (only when the
		// debug header is present). `route` is the matched route entry, if any; `routeClass`
		// decides whether this request is cached and scheduled at all.
		const info = { route, routeClass, deviceType };
		sampleInfo = info;
		sampleUrl = cacheUrl;

		// A URL TOO LONG TO BE A KEY IS PROXIED AND NOTHING ELSE. Every table this request would touch —
		// the page, raw and negative caches, the verification proof, the Target a miss discovers — is keyed
		// by this URL, and Harper refuses a key past `MAX_KEY_BYTES` with a throw. That throw used to reach
		// the catch below from the very first page read, so the crawler got a 500 for a URL the origin
		// answers. Returned before the scheduling tail, not just before the read: a miss's detached
		// discovery would throw on the same key a moment later.
		if (!CacheKey.fitsKeyLimit(cacheUrl)) {
			const resource = await proxyUnkeyable({ request, url, cacheUrl, deviceType, info });
			resolved = resource;
			if (recordBots) recordServeOutcome(resource, request, info, deviceType);
			const response = deliverResource(resource, request, info);
			sent = response;
			sampleRequest(request, info, resource, response.status, cacheUrl);
			return response;
		}

		const resource = await resolveResource({ request, url, cacheUrl, deviceType, routeClass, info });
		resolved = resource;
		// WHY THIS MISS HAPPENED (`bot_miss`), for exactly the requests bot_serve counts as origin|miss.
		// Decided by the scheduling path below, because that is where the reasons are: the gates, and —
		// detached, after its Target read — whether the URL is new, waiting for a render, or suppressed.
		const onMiss =
			recordBots && info.cacheStatus === 'miss' && info.source === 'origin'
				? (cause) => recordMiss(cause, { route: info.route, routeClass, cacheUrl, botName: request.botName })
				: null;
		maybeSchedule(resource, routeClass, route, request.botName, onMiss, {
			renderTimedOut: info.renderNowStatus === 'timeout',
			cacheStatus: info.cacheStatus,
		});
		// An entity serve is demand for the page that answered it — the canonical's, which owns the target.
		recordDemand({
			resource,
			routeClass,
			route,
			cacheUrl: info.entity?.url ?? cacheUrl,
			botName: request.botName,
			cacheStatus: info.cacheStatus,
		});
		// DEMAND-DRIVEN HEAL, default off and a no-op unless an invalidation is what cost this request
		// its cache serve (`info.invalidatedBy` is set only when the epoch was consulted, which happens
		// only when the page would otherwise have been served). Detached inside, like maybeSchedule —
		// and gated on the same `routeClass`, since a passthrough route still serves from cache.
		maybeAccelerateHeal({
			url: cacheUrl,
			cacheKey: info.cacheKey,
			invalidatedBy: info.invalidatedBy,
			routeClass,
		});
		if (recordBots) {
			recordServeOutcome(resource, request, info, deviceType);
		}
		// A page served from cache may be due a check against the origin (util/serveCheck.js). Deferred
		// inside: nothing about this response waits on it.
		maybeServeCheck(resource, request, info, cacheUrl);

		const response = deliverResource(resource, request, info);
		sent = response;
		// REQUEST SAMPLING (util/sampling.js), after delivery so a sampler sees the status actually sent — a
		// conditional 304 included. A null check when sampling is off; it never awaits and never throws.
		sampleRequest(request, info, resource, response.status, cacheUrl);
		return response;
	} catch (e) {
		failed = true;
		originUnreachable = isOriginFetchFailure(e);
		originDeadline = isOriginDeadline(e);
		// The pass-through deadline is an answer this handler chose, not a fault in it: one summary line a
		// minute rather than an error per request, which during an origin outage is one per crawler miss.
		if (originDeadline) noteDeadline(e);
		else logger.error(e);
		sent = originDeadline ? deadlineAnswer() : { headers: {}, status: 500 };
		// An answer this handler made is a visit like any other: a URL-stable sample that skipped it would
		// read as a longer gap between visits.
		if (sampleInfo !== null) sampleRequest(request, sampleInfo, null, sent.status, sampleUrl);
		return sent;
	} finally {
		countHealth(sampleInfo, resolved, {
			status: failed ? (sent?.status ?? 500) : sent?.status,
			ms: performance.now() - startedAt,
			failed,
			originUnreachable,
			originDeadline,
		});
	}
}

/**
 * What a crawler is answered when the origin sent no headers within `origin.passthroughDeadline.timeout`:
 * the configured status, empty, never to be cached by anything in front. A 503 carries `Retry-After`.
 */
function deadlineAnswer() {
	const { status, retryAfter } = config.origin.passthroughDeadline;
	const headers = { 'cache-control': 'no-store' };
	if (status === 503 && retryAfter > 0) headers['retry-after'] = String(Math.ceil(retryAfter / 1000));
	return { status, headers };
}

// Per worker: how many deadline answers since the last summary line, and when that line was written.
const DEADLINE_LOG_INTERVAL_MS = 60_000;
let deadlinesUnlogged = 0;
let deadlineLoggedAt = 0;

function noteDeadline(error) {
	deadlinesUnlogged++;
	const now = Date.now();
	if (now - deadlineLoggedAt < DEADLINE_LOG_INTERVAL_MS) return;
	logger.warn(
		`[prerender] ${deadlinesUnlogged} crawler request(s) on this worker answered ` +
			`${config.origin.passthroughDeadline.status} since the last such line: ${error.message}`
	);
	deadlinesUnlogged = 0;
	deadlineLoggedAt = now;
}

/**
 * Count this request for the health line (util/health.js) — always, unlike the analytics above, which
 * `analytics.enabled` gates. The route label is `route_serve`'s. A served snapshot's age is judged against
 * its route's `renderInterval`, else `render.defaultInterval`: the cadence the route promises.
 */
function countHealth(info, resource, { status, ms, failed, originUnreachable, originDeadline }) {
	// Called from a `finally`: a throw here would replace the response already built with an error.
	try {
		const source = info?.source ?? null;
		const snapshot = (source === 'cache' || source === 'entity') && resource?.lastCached;
		countServe({
			route: info?.route?.path ?? info?.routeClass ?? 'unrouted',
			source,
			status,
			ms,
			failed,
			originUnreachable,
			originDeadline,
			madeHere: resource?.madeHere === true,
			ageMs: snapshot ? Date.now() - new Date(resource.lastCached).getTime() : undefined,
			intervalMs: info?.route?.renderInterval ?? config.render.defaultInterval,
		});
	} catch {
		// Counting must never cost a crawler its response.
	}
}

// The cache statuses that served a rendered snapshot from this node's cache, and the raw-document one.
const SNAPSHOT_SERVES = new Set(['hit', 'swr', 'verified', 'entity']);

/**
 * Hand a cache serve to the serve-time check (util/serveCheck.js): the served bytes for a snapshot (none
 * on a HEAD, which sends nothing and has nothing to read) with its headers as stored — parsed later, only
 * when a check is due, never before this response — and the stored facts for a raw document. An entity
 * serve is checked as the page it served — the canonical's URL and key, never the spelling's.
 */
function maybeServeCheck(resource, request, info, cacheUrl) {
	if (!config.changeProbe.serveCheck?.enabled || info.source === 'origin') return;
	const kind = SNAPSHOT_SERVES.has(info.cacheStatus) ? 'page' : info.cacheStatus === 'raw' ? 'raw' : null;
	if (!kind || (kind === 'page' && request.method === 'HEAD')) return;
	considerServeCheck({
		kind,
		url: info.entity?.url ?? cacheUrl,
		lastCachedMs: resource?.lastCached ? new Date(resource.lastCached).getTime() : NaN,
		body: kind === 'page' ? info.cachedBody : undefined,
		headers: kind === 'page' ? (resource?.headers ?? null) : null,
		cacheKey: kind === 'page' ? (info.entity?.cacheKey ?? info.cacheKey ?? resource?.cacheKey ?? null) : null,
		facts: kind === 'raw' ? (resource?.facts ?? null) : null,
		rawKey: kind === 'raw' ? (info.rawKey ?? null) : null,
		deviceType: info.deviceType ?? null,
		botName: request.botName,
		route: info.route,
	});
}

// Serve-outcome analytics, recorded once the request has resolved to a resource. `bot_request`
// (above, at ingress) is raw bot volume; this is what actually answered the request — the
// rollout success metrics. What each one MEANS and what a dashboard does with it lives in the
// catalog (`src/metrics.js`), which is also what `GET /prerender_admin/metrics` serves; this
// comment covers only why the emissions are shaped this way HERE.
//
// FOUR METRICS RATHER THAN TWO WITH MORE DIMENSIONS, because recordAnalytics has exactly three
// dimension slots (path/method/type) and bot_serve's are all taken. The per-route variants carry
// the route label instead of the bot, which is what makes each route's renderInterval tunable
// independently. The route label is the matched route's path ('/', '/catalog/', '/product/prd-' —
// tiny, stable cardinality), else the route class for passthrough, else 'unrouted'.
//
// Cost: two counter bumps per request plus two numeric samples on a cache hit (recordAnalytics
// buffers in a Map and flushes on Harper's analytics timer) — no storage touch, no await,
// nothing added to response latency.
//
// Exported for tests, which assert the emissions this function makes per outcome.
export function recordServeOutcome(resource, request, info, deviceType) {
	const route = info.route?.path ?? info.routeClass ?? 'unrouted';
	metrics.botServe(info.source, info.cacheStatus, request.botName);
	metrics.routeServe(route, info.cacheStatus, deviceType);
	// An entity serve is a served snapshot too: its age is the age of the render the crawler received.
	if ((info.source === 'cache' || info.source === 'entity') && resource.lastCached) {
		// lastCached is a schema Date — guard truthiness FIRST, then coerce, exactly like the
		// expiresAt read above: `new Date(null)` is epoch 0 (not NaN), so an unguarded null
		// would record age ≈ Date.now() and poison the metric. Past the guard, a Date, number,
		// or serialized string all compare correctly; a malformed value yields NaN, and a
		// negative age (cross-node clock skew on a page another node just wrote) would poison
		// the mean — both fail the >= 0 check and record nothing.
		const age = Date.now() - new Date(resource.lastCached).getTime();
		if (age >= 0) {
			metrics.pageAge(age, request.botName, deviceType);
			metrics.routePageAge(age, route, info.cacheStatus, deviceType);
		} else {
			// COUNT the discards instead of throwing them away. A negative age is a page whose
			// `lastCached` is in this node's future, i.e. cross-node clock skew — and that is the only
			// evidence anywhere of how large the skew actually is. `invalidation.pad` exists partly to
			// cover it and its default is otherwise justified only by the in-flight-render argument,
			// which is certain but bounds a different quantity. One counter, and the number stops being
			// silently discarded on every served request.
			metrics.pageAgeNegative(request.botName, deviceType);
		}
	}
}

// Resolve the request into { url, cacheUrl, deviceType, routeClass, route }, dispatching on
// ingress mode. In 'forwarded' mode isBotRequest already resolved + stashed the target; the
// fallback resolve guards against direct calls. Returns null when a forwarded request
// can't be resolved (e.g. an unusable forwarded host), or the host is not in `domains` => the
// caller 400s.
function resolveBotTarget(request) {
	if (isForwardedMode()) {
		const target = request._prerenderTarget ?? resolveForwardedRequest(request);
		if (!target) return null;
		return {
			url: target.url,
			cacheUrl: target.cacheUrl,
			deviceType: target.deviceType,
			routeClass: target.routeClass,
			route: target.route,
		};
	}

	// Native/prefix mode: the request path (minus the bot prefix) IS the absolute target URL.
	// Classification still applies — it is what carries the folded excludePathPatterns into
	// this mode — but the allowlist stays the global `url.queryParams`, so the key is
	// unchanged. canonicalizeUrl has already proved the URL parses by the time we classify.
	const cacheUrl = canonicalizeUrl(request.url.slice(config.ingress.botPathPrefix.length), config.cacheKey.queryParams);
	const url = URL.parse(cacheUrl);
	if (!url || !admitTarget(url)) return null;
	const { routeClass, entry } = classifyPath(url.pathname);
	return {
		url,
		cacheUrl,
		deviceType: sanitizeDeviceType(request.headers.get(config.ingress.deviceTypeHeader)),
		routeClass,
		route: entry,
	};
}

// The origin proxy for a URL whose keys would exceed Harper's limit (`CacheKey.fitsKeyLimit`). It is
// `bypass` for the same reason a non-GET is: not a cacheable request at all, so nothing was looked up,
// and every consumer of the status already treats it that way (no demand, no raw or negative lookup,
// not a miss). The origin_fetch reason is its own, so the two stay apart in the analytics.
async function proxyUnkeyable({ request, url, cacheUrl, deviceType, info }) {
	logger.warn(
		`Proxying a ${Buffer.byteLength(cacheUrl)}-byte URL uncached: its cache key would exceed the ` +
			`${MAX_KEY_BYTES}-byte key limit (${cacheUrl.slice(0, 200)}…)`
	);
	info.cacheStatus = 'bypass';
	info.source = 'origin';
	return fetchOriginResource({
		url,
		deviceType,
		method: request.method,
		headers: request.headers,
		body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request._nodeRequest,
		reason: 'key-too-long',
	});
}

// Resolve the resource to serve: an origin proxy for non-GET/HEAD, else a fresh cache hit,
// an on-demand render, or an origin proxy per the miss mode. Populates the debug `info`
// (cacheKey/url/cacheStatus/source/renderNowStatus) as a side effect.
async function resolveResource({ request, url, cacheUrl, deviceType, routeClass, info }) {
	if (request.method !== 'GET' && request.method !== 'HEAD') {
		logger.warn(`Unexpected Request ${request.method} ${url}`);
		info.cacheStatus = 'bypass';
		info.source = 'origin';
		return fetchOriginResource({
			url,
			deviceType,
			method: request.method,
			headers: request.headers,
			body: request._nodeRequest,
			reason: 'bypass',
		});
	}

	// `cacheUrl` is the canonical URL-half (already computed at ingress); it IS the cache-key
	// url component, so no re-normalization here. Recorded even for a class we never cache,
	// because "what key WOULD this be" is the first thing to check when a URL unexpectedly
	// isn't being served from cache.
	const cacheKey = CacheKey.toCacheKey({ url: cacheUrl, deviceType });
	info.cacheKey = cacheKey;
	info.url = cacheUrl;

	// Note a non-prerender class still SERVES from cache here — it only never populates one
	// (`maybeSchedule` below). See resolveServingPolicy for why that matters.
	const { skipCache, missMode, missModeExplicit } = resolveServingPolicy(routeClass, request.method, request.headers);

	const page = skipCache ? null : await PrerenderedPage.get(cacheKey);
	// expiresAt is a schema `Date` (stored from Date.now()); read it robustly so a Date,
	// number, or serialized string all compare correctly — cf. the Number() coercion in
	// util/renderNow.js. A bad/missing value yields NaN => not servable from cache.
	const expiresAtMs = page && page.expiresAt ? new Date(page.expiresAt).getTime() : NaN;
	// Threaded from here rather than re-parsed: `lastCached` was being turned into a number two to
	// three times per served request across this file and response.js.
	const lastCachedMs = page && page.lastCached ? new Date(page.lastCached).getTime() : NaN;
	const now = Date.now();

	// READ THE EPOCH ONLY WHEN THIS REQUEST WOULD OTHERWISE HAVE BEEN A CACHE SERVE. Invalidation has
	// one mode and can only ever DEMOTE, so gating on "would have served" costs no correctness at all,
	// while a miss, a cache skip, a non-GET, a page already past its SWR window, and
	// `invalidation.enabled: false` every one of them pay ZERO added cost. The gate is also what makes
	// the `invalidated` counter mean "cache serves this invalidation is costing us" rather than an
	// unbounded tally of every stale key in the scope.
	// `info.route` is the entry matched at ingress, so this costs no second classification and cannot
	// disagree with the route label the metrics already used.
	const epoch =
		page && expiresAtMs + config.page.swrTtl > now ? await resolveInvalidation(routeScopeForEntry(info.route)) : null;

	// SECOND GATE, INSIDE THE FIRST. The epoch read above already costs nothing unless this request
	// would have been a cache serve; this one costs nothing unless the epoch is actually about to
	// REFUSE it. So a page that is merely covered by an invalidation and post-epoch — the steady state
	// once a scope has healed — pays no verification read at all, and the only requests that do pay
	// one are those already committed to an origin round trip.
	const { verifiedAtMs, basisAtMs } =
		epoch && !(lastCachedMs > epoch.at) ? await resolveVerification(cacheUrl) : NO_VERIFICATION;

	const { status, servable, invalidatedBy, exemptedBy } = resolveServeStatus({
		expiresAtMs,
		lastCachedMs,
		swrTtl: config.page.swrTtl,
		now,
		epoch,
		verifiedAtMs,
		basisAtMs,
	});
	info.invalidatedBy = invalidatedBy;

	if (servable) {
		// READ THE BODY BEFORE COMMITTING TO THE CACHE SERVE. A record whose blob file is gone
		// (harper#2134: the invalidate path unlinks blobs live records still reference; replication
		// also lands records whose bytes never arrived) used to be discovered only once the body was
		// already streaming — after the status, the headers and the `bot_serve` hit row had all been
		// committed. The crawler got a truncated document under a 200 and every signal said cache
		// hit. Reading here converts that into an ordinary origin serve: correct bytes, and counted.
		//
		// Buffering is affordable BECAUSE OF THE MEASURED SIZE DISTRIBUTION of this corpus: mean
		// 223 KB, p99 322 KB, hard max 420 KB, no tail; a full cold read is p50 0.75 ms / p99
		// 0.94 ms, on the libuv threadpool rather than the event loop. If page bodies ever grow
		// unbounded, revisit — streaming with a first-chunk peek trades this guarantee for memory.
		const cached = await materializeCachedBody(page, request.method);
		if (cached.ok) {
			info.cachedBody = cached.body;
			// An exempted serve reports 'verified', not the underlying hit/swr. Folding it into 'hit'
			// would make the feature invisible in exactly the metric an operator would use to judge it,
			// and would inflate the freshness signal with pages that are old but proven.
			info.cacheStatus = exemptedBy ? 'verified' : status;
			info.source = 'cache';
			return page;
		}
		// GONE and SLOW are separated on purpose: they have different causes and different fixes.
		// `blob-missing` is a dangling reference (harper#2134) — the bytes are not coming back, and the
		// page is repaired by its next render. `blob-timeout` is a read still in progress, which in
		// practice means a base copy is streaming that blob right now (harper-pro#683) — the bytes DO
		// arrive, just not within a crawler's patience. Folding them together would have hidden the
		// second behind the first: the timeout cohort only appeared once a copy was running.
		const timedOut = cached.reason === 'timeout';
		// NOT `status` — that name is taken by the freshness verdict from resolveServeStatus above.
		const failStatus = timedOut ? 'blob-timeout' : 'blob-missing';
		// The serve_error counts the LOCAL blob fault and is emitted regardless of how the request is
		// ultimately answered — it is the blob-health signal, not the serve-outcome one (bot_serve is).
		metrics.serveError(timedOut ? 'blob-timeout' : 'blob-unreadable');

		// TRY THE RESIDENCY OWNER BEFORE THE ORIGIN. Both failure modes here are receive-side: the
		// owner granted every render claim for this key (claims are owner-scoped and callbackOrigin
		// points the result back at the granting node), so its blob is a written ORIGINAL, never a
		// received replica — the node most likely to hold complete bytes, a few ms away. The rescue
		// serves the real prerendered snapshot where the origin proxy would serve raw un-prerendered
		// markup, and an intra-cluster fetch is ~50x cheaper than the origin round trip. Inert unless
		// `peerRescue` is configured; origin remains the backstop for every miss (owner is this node,
		// owner unreachable, owner's own read fails).
		let rescue = await rescueFromOwner({ cacheKey, cacheUrl });
		// THE OWNER'S COPY IS JUDGED BY THE SAME RULE THE LOCAL ONE WAS. The local record proved itself
		// servable, but it is the replica — and replication lag is exactly when blob faults cluster, so
		// the owner's newer metadata may already say this page must not be served: hard-expired by the
		// change probe, or re-rendered before an epoch the local copy postdates. Serving those bytes as a
		// 200 because the LOCAL row said so would hand the crawler the very page the probe acted to stop.
		// Decided here rather than on the owner so that one node, one epoch and one config decide the
		// whole request, and so the endpoint stays a dumb read (http_handlers/peer_page.js). The
		// verification pair still applies: the owner is never older than the local copy, so a proof
		// that exempted the local render exempts the owner's too.
		if (rescue.ok) {
			const owner = resolveServeStatus({
				expiresAtMs: epochMsOf(rescue.page.expiresAt),
				lastCachedMs: epochMsOf(rescue.page.lastCached),
				swrTtl: config.page.swrTtl,
				now: Date.now(),
				epoch,
				verifiedAtMs,
				basisAtMs,
			});
			if (!owner.servable) {
				const why = owner.status === 'invalidated' ? 'invalidated' : 'past its serve window';
				rescue = { ok: false, owner: rescue.owner, reason: `the owner's copy is ${why}` };
			}
		}
		if (rescue.ok) {
			const note = timedOut ? `read exceeded ${config.page.blobReadBudgetMs}ms` : 'unreadable';
			logger.warn(
				`cached blob ${note} for ${cacheKey}; served the owner's copy (${rescue.owner}, ${Math.round(rescue.ms)}ms)`
			);
			info.cachedBody = rescue.body;
			// Its own status rather than the freshness verdict: the rescue rate is the number an
			// operator trends against replication churn, and it must not inflate 'hit'.
			info.cacheStatus = 'peer-rescue';
			info.source = 'cache';
			// A plain view assembled from the OWNER's metadata, not the local record: the bytes and
			// their headers (content-encoding above all) must come from the same version, and the owner
			// writes every render for this key, so its copy is never older than the local one.
			return {
				statusCode: rescue.page.statusCode,
				headers: rescue.page.headers,
				lastCached: rescue.page.lastCached,
				expiresAt: rescue.page.expiresAt,
				isIndexable: rescue.page.isIndexable,
				cacheKey,
				deviceType,
				url: cacheUrl,
			};
		}

		if (timedOut) {
			logger.warn(
				`cached blob read exceeded ${config.page.blobReadBudgetMs}ms for ${cacheKey}; serving origin instead` +
					(rescue.reason === 'disabled' ? '' : ` (peer rescue: ${rescue.reason})`)
			);
		} else {
			logger.error(`cached blob unreadable for ${cacheKey}; serving origin instead`, cached.error);
		}
		info.cacheStatus = failStatus;
		info.source = 'origin';
		// A page row was found and is not being served: see `stripConditionals` below.
		info.stripConditionals = true;
		return fetchOriginResource({
			url,
			deviceType,
			method: request.method,
			headers: request.headers,
			stripValidators: true,
			reason: failStatus,
		});
	}

	info.cacheStatus = skipCache ? 'skip' : status === 'invalidated' ? 'invalidated' : page ? 'stale' : 'miss';

	// AN INVALIDATION IS NOT A MISS FOR THE ON-DEMAND LEVERS. Without this, `defaultMissMode:
	// 'prerender'` turns every authorized request for a still-fresh-but-invalidated page into a
	// schedule write at `currentMinuteMs()` — unjittered, which is the herd this feature exists to
	// avoid — plus up to `renderNow.timeoutMs` (30s) of polling for a render that has no reason to
	// arrive. An EXPLICIT `missHeader: prerender` still wins: that is a deliberate "heal this one URL
	// now", and it is exactly the gesture an operator uses to verify a rehearsal.
	const effectiveMissMode = status === 'invalidated' && !missModeExplicit ? 'origin' : missMode;

	if (effectiveMissMode === 'prerender') {
		const rendered = await renderNow({
			url,
			cacheUrl,
			deviceType,
			cacheKey,
			request,
			routeScope: routeScopeForEntry(info.route),
			pageFound: Boolean(page),
		});
		info.renderNowStatus = rendered.renderNowStatus;
		info.stripConditionals = rendered.stripConditionals === true;
		// 'hit' served the fresh render; on timeout we served the fallback (a cached page
		// when miss=false, else the origin proxy / 504).
		info.source = rendered.renderNowStatus === 'hit' ? 'rendered' : rendered.resource.miss ? 'origin' : 'cache';
		return rendered.resource;
	}

	// A TRUE MISS: nothing was found under this key, and the request is not an operator asking for the origin
	// as it stands now. The entity serve, the raw cache and the negative cache all answer only this.
	const trueMiss = info.cacheStatus === 'miss' && !(missModeExplicit && effectiveMissMode === 'origin');

	// THE ENTITY SERVE (util/entityServe.js): this spelling has no page, but its entity's canonical may — a
	// rendered page, which is a better answer than a stored origin document, so it is asked first. Every
	// refusal falls through to the raw and negative caches and the origin exactly as before.
	if (trueMiss && entityServeApplies(info.route)) {
		const { serve } = await resolveEntityServe({ cacheUrl, deviceType, route: info.route, botName: request.botName });
		if (serve) {
			info.cachedBody = serve.body;
			info.cacheStatus = 'entity';
			info.source = 'entity';
			info.entity = { url: serve.url, cacheKey: serve.cacheKey };
			return serve.page;
		}
		// A FALL-THROUGH HERE MAY BE BEHIND VALIDATORS THIS PLUGIN HANDED OUT. An earlier entity serve gave
		// this spelling's crawler the canonical snapshot's own validators (`page.snapshotValidators`): its
		// `If-Modified-Since` is a render time, newer than an origin's or a raw document's `Last-Modified`
		// that does not track content, so it would answer 304 and keep the old snapshot — after its
		// canonical was invalidated, expired or re-spelled, which is exactly why this fell through. So it is
		// treated like a page row this request will not serve: the crawler's validators decide nothing.
		if (config.page.snapshotValidators) info.stripConditionals = true;
	}

	// THE RAW-DOCUMENT CACHE (util/rawCache.js), and note the status it is gated on: `miss` ONLY.
	//
	// A miss is the one verdict that proves nothing is cached and — on a discovery-gated route, which
	// is the population this exists for — that nothing is scheduled either. Every other status that
	// reaches here FOUND a page row: 'stale', 'invalidated', 'blob-missing', 'blob-timeout'. A page row
	// means a Target, which means a render is coming, and for those the LIVE origin is a better answer
	// than a stored copy of it. Widening this to 'stale' would trade a live document for one up to a
	// day old on exactly the URLs that have a render scheduled.
	//
	// 'skip' and 'bypass' are excluded for the same reason they record no demand: they never looked, so
	// they can neither prove nor disprove that anything is cached.
	//
	// An EXPLICIT `missHeader: origin` is excluded too, and that one is not obvious. It leaves
	// `cacheStatus` at 'miss' (only `Cache-Control: no-cache` sets `skip`), but it is an authorized
	// operator asking for what the origin has RIGHT NOW — usually to verify a fix. Answering it from
	// storage would make the one gesture available for checking the origin return a cached document.
	const rawPolicy = trueMiss ? rawCachePolicy(info.route) : null;
	// Per-device by default, one row per URL under `render.raw.deviceIndependent` (see `rawKeyOf`).
	// Only the STORAGE key changes: the response still reports this request's own `cacheKey`.
	const rawKey = rawPolicy ? rawKeyOf({ cacheKey, cacheUrl }, rawPolicy) : null;
	if (rawPolicy) {
		const stored = await readRawPage(rawKey);
		// A BULK INVALIDATION MUST REACH THESE TOO. Without this the feature would silently defeat
		// invalidation on exactly the routes it is enabled for: the epoch above is read only when a
		// `PrerenderedPage` row exists, and on this branch there is none, so nothing would consult it.
		// Same `!(a > b)` shape as the page path, so an unreadable timestamp fails closed. No
		// verification lookup: a verification certifies a RENDER's claims against the origin
		// (`ProbeState.pageSignature`), and nothing rendered this — an absent proof is the true answer,
		// not a missing optimisation.
		const rawEpoch = stored ? await resolveInvalidation(routeScopeForEntry(info.route)) : null;
		const refused = stored && rawEpoch && !(epochMsOf(stored.lastCached) > rawEpoch.at);
		// A REFUSED RAW PAGE MUST SAY SO, or the invalidation is defeated by a conditional request.
		// Leaving the status at 'miss' left BOTH 304 defences off — `stripValidators` below and
		// `suppressConditional` in response.js key on this exact value — so a crawler returning with
		// the `etag` it got from the stored document forwarded it to the origin, an origin whose ETag
		// is publish-date-shaped answered 304, and the crawler kept the pre-invalidation bytes while
		// every signal reported the invalidation working. That is the same hole `stripValidators` was
		// added for on the page path, reopened on this one.
		//
		// `info.invalidatedBy` is deliberately NOT set: it drives `maybeAccelerateHeal`, which pulls a
		// RENDER forward, and a raw URL owns no target to reschedule.
		if (refused) info.cacheStatus = 'invalidated';
		if (stored && !refused) {
			const body = await materializeCachedBody(stored, request.method);
			// An unreadable stored blob degrades to the origin proxy this branch replaced — the same
			// shape as the rendered-page path, and the reason both read the body before committing a
			// status. No peer rescue: a raw document is one origin fetch away, so the cheap answer is to
			// fetch it rather than to go asking other nodes for it.
			if (body.ok) {
				info.cachedBody = body.body;
				info.cacheStatus = 'raw';
				info.source = 'raw';
				info.rawKey = rawKey;
				return { ...stored, cacheKey, deviceType, url: cacheUrl };
			}
			// COUNTED AND LOGGED, never silent. The page path emits `serveError` here for a reason: a
			// dangling blob (harper#2134) or one still arriving (harper-pro#683) costs every request for
			// this key the full `blobReadBudgetMs` until the row expires, and without a counter it is
			// indistinguishable from an ordinary miss — the same request shape, the same status.
			metrics.serveError(body.reason === 'timeout' ? 'raw-blob-timeout' : 'raw-blob-unreadable');
			logger.warn(
				`raw document blob ${body.reason === 'timeout' ? 'read exceeded the budget' : 'unreadable'} for ${rawKey}; serving origin instead`
			);
		}
	}

	// THE NEGATIVE CACHE (util/negativeCache.js): the origin's own stored 404/410, gated exactly like the raw
	// cache above and for the same reasons — a TRUE miss only, never over an explicit `missHeader: origin`
	// — and consulted after it, since a stored document for this URL would be the better answer. What the
	// lookup found is carried to `afterNegativeProxy`, which stores, refreshes or drops the entry once the
	// origin has answered.
	const negativePolicy = trueMiss ? negativeCachePolicy(info.route) : null;
	const negativeKey = negativePolicy ? negativeKeyOf({ cacheKey, cacheUrl }, negativePolicy) : null;
	let negativeLookup = null;
	if (negativePolicy) {
		negativeLookup = await answerFromNegativeCache({
			key: negativeKey,
			cacheUrl,
			url,
			deviceType,
			method: request.method,
			botName: request.botName,
			policy: negativePolicy,
			epochOf: () => resolveInvalidation(routeScopeForEntry(info.route)),
			onLive: (liveUrl) => maybeReopenGone({ url: liveUrl, via: 'recheck' }),
		});
		if (negativeLookup.answered) {
			info.cachedBody = negativeLookup.body;
			info.cacheStatus = negativeLookup.cacheStatus;
			info.source = negativeLookup.source;
			return { ...negativeLookup.resource, cacheKey };
		}
	}

	info.source = 'origin';
	// A PAGE ROW WAS FOUND AND IS NOT BEING SERVED — stale (a probe hard-expire lands here), invalidated —
	// or an invalidation refused a raw document: the crawler's validators may be ones this plugin handed
	// it off that very snapshot, so they must decide nothing. `stripValidators` keeps them from the
	// origin, and `info.stripConditionals` keeps `deliverResource` from comparing them with the
	// origin's own validators. The second is the one that bit: a snapshot's `Last-Modified` is its
	// render time, and an origin whose `Last-Modified` does not track content (a template mtime, a
	// publish date) is older than that, so `If-Modified-Since` answered 304 locally and the crawler
	// kept the pre-change snapshot of a page the probe had just expired — on exactly the path Merchant
	// Center checks prices against. Only a TRUE miss and a raw serve keep ordinary conditional
	// handling: nothing this plugin served can be behind their validators — except on an entity-serve
	// route, where an earlier entity serve can be (set above).
	info.stripConditionals = Boolean(page) || info.cacheStatus === 'invalidated' || info.stripConditionals === true;
	//
	// A HEAD GOES UPSTREAM AS A HEAD. Sent as a GET, the origin built and sent a full document that
	// nothing would read: `deliverResource` drops the body of a HEAD, and the undici stream behind it
	// held its socket until `bodyTimeout` — one pinned origin connection per HEAD miss.
	const resource = await fetchOriginResource({
		url,
		deviceType,
		method: request.method,
		headers: request.headers,
		stripValidators: info.stripConditionals,
		// The cache status that led here IS the origin_fetch reason (miss/stale/skip/invalidated).
		reason: info.cacheStatus,
	});

	// THE ENTITY'S CANONICAL, off the document the crawler is about to read (util/originCanonical.js). On an
	// entityServe route every spelling is one document, so every fetch that reaches here — a miss, a stale or an
	// invalidated page — says where the product lives now. Read off the head as the bytes stream by: no second
	// origin request, and nothing this response waits on.
	const observed = tapsOriginCanonical(info.route, request.method, cacheUrl)
		? tapOriginCanonical(resource, { url: cacheUrl })
		: resource;
	// Keep what we just fetched, for the next crawler asking the same question. The capture rides the
	// body the crawler is already reading, so this costs no second origin request and — because the
	// store is detached inside `captureForRawCache` — no latency on this response. Never for a HEAD:
	// there is no body to keep, and an empty capture of a 200 is a document nobody should be served.
	const kept =
		rawPolicy && request.method !== 'HEAD'
			? captureForRawCache(observed, { cacheKey: rawKey, policy: rawPolicy, factsWant: info.route?.rawFacts ?? null })
			: observed;
	// Same rule for a 404/410: the store is detached. The two never both attach — the raw cache stores
	// only 200s, the negative cache only its configured statuses.
	return negativePolicy
		? afterNegativeProxy(kept, {
				key: negativeKey,
				cacheUrl,
				policy: negativePolicy,
				lookup: negativeLookup,
				method: request.method,
			})
		: kept;
}

// WHY A MISS HAPPENED, one cause per origin-served miss: the `bot_miss` counter, and the same URL into
// that cause's distinct-URL sketch (util/crawlStats.js), so requests per distinct URL — how often a
// miss is a URL asked for AGAIN — can be read per cause. That second number is what decides whether a
// class of misses is worth covering: a render serves the requests that come after it, and a URL asked
// for once gets none. The causes are a closed set (metrics.js MISS_CAUSES).
//
// Exported for tests.
export function recordMiss(cause, { route, routeClass, cacheUrl, botName }) {
	metrics.botMiss(cause, route?.path ?? routeClass ?? 'unrouted', botName);
	recordMissBreadth(cause, cacheUrl);
}

// The cause an origin status alone decides. A 200 is not decided here: the gates and the Target read
// below say what kind of 200 miss it was.
const statusCause = (statusCode) => {
	if (statusCode === 404 || statusCode === 410) return 'not-found';
	// A crawler's conditional GET the origin answered 304: the page is real and the crawler's copy is
	// current, but we hold none. Not a redirect — the validators ride a plain miss to the origin.
	if (statusCode === 304) return 'not-modified';
	if (statusCode >= 300 && statusCode < 400) return 'redirect';
	if (statusCode >= 400 && statusCode < 500) return 'client-error';
	if (statusCode >= 200 && statusCode < 300) return 'uncacheable';
	return 'origin-error';
};

// Schedule the URL for prerendering after a cacheable origin miss (a fresh 200 the caller
// didn't already have cached). Only a `prerender` path is ever scheduled — which now also
// covers what `excludePathPatterns` used to gate separately, since those patterns compile
// into passthrough routes (see util/routeClass.js).
//
// The discovery gates sit HERE, not in handlePageScheduling: a route-gated miss skips the detached
// Target.get entirely, which matters on a gated combinatorial route where misses are most of
// the traffic. A BOT-gated true miss pays one detached read while `render.suppression.gone.reopen` is
// on, to see a gone target answering 200 again (`reopenFromTraffic`). The gates stop target CREATION
// only — an existing target's miss was a no-op in handlePageScheduling anyway — so
// `discovery_gated` counts gated misses, not denied mints.
//
// The ENTITY gate is the exception to "the gates sit here", and necessarily so: it asks whether
// ANOTHER URL of the same entity has a target, which is a read, and it only means anything for a URL
// with no target of its own. So it runs inside handlePageScheduling, after the existing-row check —
// still detached, still off the response.
//
// `onMiss`, when given, is told WHY this request missed (`recordMiss`) — exactly once, here for every
// cause the gates decide and from `handlePageScheduling` for the rest. Exported for tests.
export function maybeSchedule(
	resource,
	routeClass,
	route,
	botName,
	onMiss = null,
	{ renderTimedOut = false, cacheStatus = null } = {}
) {
	// An on-demand render that did not land in time missed for THAT reason, whatever its fallback
	// answered with (the origin, or render-now's own 504): the cause is render latency, not the status
	// the fallback happened to return. Scheduling below proceeds as it would have, untold.
	if (renderTimedOut && onMiss) {
		onMiss('render-timeout');
		onMiss = null;
	}
	if (routeClass !== PRERENDER) return onMiss?.('passthrough');
	if (!resource.miss || resource.statusCode !== 200) return onMiss?.(statusCause(resource.statusCode));
	if (route && route.discoverTargets === false) {
		metrics.discoveryGated('route', botName);
		return onMiss?.('gated-route');
	}
	if (!botMayDiscover(botName)) {
		metrics.discoveryGated('bot', botName);
		// A BOT THAT MAY NOT ADD A TARGET MAY STILL REOPEN ONE (util/goneReopen.js). The discovery gate stops
		// crawlers minting URLs nobody declared; a gone-suppressed row is a URL the rotation already held, so
		// the origin answering 200 for it is evidence whichever crawler asked. A true miss only: a suppressed
		// target has no page, so anything else found a row in rotation and has nothing to reopen. Detached,
		// like the discovery read, and never on a route-gated path (that return is above).
		// Never on a HEAD: the origin's HEAD handler is not the page, and plenty answer 200 to any path.
		// Reopening a target is a claim that the page exists, and that takes a GET's status.
		if (cacheStatus === 'miss' && resource.method !== 'HEAD' && config.render.suppression.gone.reopen.enabled) {
			setImmediate(reopenFromTraffic, resource);
		}
		return onMiss?.('gated-bot');
	}
	setImmediate(handlePageScheduling, resource, route, botName, onMiss);
}

// A gated bot's origin 200 on a minting route: reopen the URL's target if it is gone-suppressed. Exported
// for tests.
export async function reopenFromTraffic(resource) {
	try {
		if (!isPrerenderCandidate(resource)) return;
		await maybeReopenGone({ url: canonicalizeUrl(resource.url, ['*']), via: 'traffic' });
	} catch (e) {
		logger.error(e);
	}
}

// Cache statuses that never looked for a page row, so they can neither prove nor disprove that a
// Target exists: a non-GET or an over-limit URL (`bypass`) and a deliberate cache skip (`skip`). They are
// not `miss` either — a miss LOOKED and found nothing — so they take neither branch below and record no
// demand. That is the conservative reading of an ambiguous request, not a claim that on-demand
// traffic is illegitimate: a render-now MISS still records, because it looked, found nothing, and
// is about to mint the Target that makes the URL real.
const NO_PAGE_LOOKUP = new Set(['bypass', 'skip']);

// Demand signal: the demand tracker's visit ring (util/visitFilter.js), read by util/demand.js and
// the cadence ladder (util/demandLadder.js). Keyed on the device-free URL, since cadence resolves per
// URL and dropping the device split halves the distinct count the filter carries. No-op unless
// `demand.enabled`.
//
// DELIBERATELY OUTSIDE the `recordBots` analytics gate: that gate is about analytics volume,
// whereas this feeds scheduling — turning analytics down must not silently demote the corpus for
// lack of observed traffic.
//
// BOTH GATES BELOW EXIST TO HOLD THE RING'S FILL FACTOR DOWN, and that is a correctness concern,
// not a tidiness one. Fill sets the false-positive rate (~fill^k), and a saturated ring does not
// fail loudly — it answers "visited" for everything, so the ladder promotes the whole corpus to
// its floor and the visit signal stops being a signal. `bitsPerSlice` is sized for the URLs a
// consumer can actually act on, so anything else recorded here is spent budget.
//
//   ROTATION. The ladder only ever probes URLs that own a Target. `cacheStatus` is the sharper
//   test than `resource.miss`: 'stale', 'invalidated', 'blob-missing' and 'blob-timeout' all
//   served from the origin but FOUND a page row, and a page row exists only where a Target does,
//   so treating those as unvisited would demote pages that are merely late. 'miss' is the one
//   status that proves nothing was found, and it still counts when THIS request is what puts the
//   URL into the rotation — a cacheable 200 on a route that mints targets. It does not when the
//   route is discovery-gated (combinatorial facet URLs, which own no Target and never will) or
//   the origin returned no page (404s for URLs that predate the deployment).
//
//   BOT. `demand.bots`, mirroring `ingress.discoveryBots`. Cadence is render budget, so a
//   deployment usually wants it allocated by the engines it serves rather than by every crawler
//   that walks the corpus.
export function recordDemand({ resource, routeClass, route, cacheUrl, botName, cacheStatus }) {
	if (routeClass !== PRERENDER) return;
	// 'raw' IS NOT OWNERSHIP, and this is the one place that would get it wrong for free. The rule
	// above reads "found a page row, therefore a Target exists" — but a raw serve found a `RawPage`,
	// which is precisely the population that owns NO Target and never will. Counting it would feed the
	// ladder's Bloom filter the combinatorial facet space it is explicitly sized to exclude, and a
	// saturated ring does not fail loudly: it answers "visited" for everything, and the visit signal
	// stops being a signal for the corpus that does own targets.
	// A stored 404 is the same case again: nothing rendered it and no Target owns it.
	const owned =
		cacheStatus !== 'miss' &&
		cacheStatus !== 'raw' &&
		cacheStatus !== 'negative' &&
		cacheStatus !== 'negative-revalidate' &&
		!NO_PAGE_LOOKUP.has(cacheStatus);
	const minting = cacheStatus === 'miss' && resource.statusCode === 200 && route?.discoverTargets !== false;
	if (!owned && !minting) return;
	if (!botCountsAsDemand(botName)) return;
	recordVisit(cacheUrl);
}

// On-demand render: force an immediate one-off render and wait for the fresh result,
// bypassing both the cache and the origin proxy. Returns { resource, renderNowStatus }
// where renderNowStatus is 'hit' (fresh render served) or 'timeout' (fell back).
async function renderNow({ url, cacheUrl, deviceType, cacheKey, request, routeScope, pageFound = false }) {
	const since = Date.now();

	// `fromSitemap` COMES FROM THE TARGET, and this fixes a pre-existing bug: `put` REPLACES the
	// record, so the hardcoded `false` this call used to pass silently cleared the flag on any
	// sitemap-sourced URL somebody rendered on demand. `claim` then reported `isFromSitemap: false`
	// to the renderer, which skips serializing a non-indexable page unless it is sitemap-listed — so
	// one authenticated render-now could quietly stop that page being cached at all, and the next
	// scheduled render would re-file the same `false` from a schedule row nobody suspected.
	// The target is the field's source of truth (`RenderQueue` re-derives it from there on every
	// reschedule for exactly that reason). NO target is the legitimate render-now one-off shape, where
	// `false` is the true answer.
	const renderTarget = await Target.get({ id: cacheUrl, select: ['sitemapUrl', 'renderInterval', 'demandInterval'] });

	// Force an immediately-claimable schedule row. No Target is created, so processJobResult
	// won't reschedule it — and drops the schedule row once the result lands — keeping this a
	// single render rather than a recurring target. Concurrent render-now requests for the same
	// URL collapse onto this one row; the feature is authenticated, so we accept the small window
	// where a spammed key can re-render.
	//
	// WHICH ROW. For a device in `deviceTypes.default` it is the URL row — the one the recurring
	// rotation uses — so a render-now on a target-backed URL PULLS ITS NEXT RENDER FORWARD (every
	// device, together, exactly as the rotation would have rendered it) rather than adding a
	// one-device render beside it and de-aligning the pair. For a device that is merely
	// `supported`, the URL row cannot carry it (a URL job renders the default set), so it is a
	// per-device row: one render of that one device, stored and retired, the URL row untouched.

	const scheduleKey = config.deviceTypes.default.includes(deviceType) ? cacheUrl : cacheKey;
	// `fileDueNow`: a row already due, or marked by the change probe, keeps its place and its mark.
	await fileDueNow(scheduleKey, {
		fromSitemap: !!renderTarget?.sitemapUrl,
		// PRESERVED WHEN THERE IS A TARGET, `null` WHEN THERE IS NOT — and the difference matters because
		// `put` replaces the record. This key may be a real target's recurring row (a warm-on-demand
		// render-now), and filing `null` there would strip its cadence and demote the page in the next
		// sweep. With no target this is the render-now one-off shape, which has no cadence to record: the
		// row is dropped once the result lands. Either way it is due at the current minute, so its own
		// ranking is unaffected — this is about not damaging the row on the way past.
		effectiveInterval: renderTarget ? resolveEffectiveInterval(cacheUrl, renderTarget) : null,
	});

	// Wake idle consumers now instead of waiting out the periodic status sync. Only from `empty`: a
	// paused queue stays paused (the render then simply times out to the fallback), and an `unready` one
	// stays unready — it could not grant the job anyway.
	await QueueState.noteWork();

	const page = await pollForFreshRender({
		get: (key) => PrerenderedPage.get(key),
		cacheKey,
		since,
		timeoutMs: config.renderNow.timeoutMs,
		pollIntervalMs: config.renderNow.pollIntervalMs,
		sleep,
	});

	if (page) {
		return { resource: page, renderNowStatus: 'hit' };
	}

	// The render didn't land before the timeout — fall back per config.
	const { fallback } = config.renderNow;

	if (fallback === 'error') {
		return {
			// `madeHere`: the health line counts this 504 as the plugin's own, not a relayed origin error.
			resource: {
				miss: true,
				statusCode: 504,
				url: String(url),
				deviceType,
				headers: {},
				content: null,
				madeHere: true,
			},
			renderNowStatus: 'timeout',
		};
	}

	if (fallback === 'stale') {
		const stale = await PrerenderedPage.get(cacheKey);
		// `fallback: 'stale'` is opt-in STALENESS — it deliberately serves a page past its window, so
		// no freshness check belongs here. An invalidation is a different statement: not "this is old"
		// but "this is WRONG", and serving it would defeat the invalidation on the one path that reads
		// the cache without ever passing the gate above (it got here with `skipCache` true, so this is
		// the request's first and only epoch read).
		if (stale) {
			const staleLastCachedMs = stale.lastCached ? new Date(stale.lastCached).getTime() : NaN;
			const epoch = await resolveInvalidation(routeScope);
			if (!epoch || staleLastCachedMs > epoch.at) return { resource: stale, renderNowStatus: 'timeout' };
		}
	}

	// 'origin' (default), or 'stale' with no cached page to serve. If an invalidation is active
	// for this scope, strip the crawler's conditional validators — the same 304 defeat the direct
	// origin path in resolveResource closes: the validators came from us, off a snapshot the epoch
	// may have just invalidated, and an origin whose ETag is publish-date-shaped answers 304,
	// letting the crawler keep pre-change bytes while the request records renderNowStatus:
	// 'timeout' and every signal reads as success. Stripping whenever ANY epoch is active for the
	// scope (rather than re-deriving this page's exact verdict) over-strips at worst — the cost is
	// a full origin response instead of a 304, only while an invalidation row exists. And whenever a
	// page row was found at all, for the reason `stripConditionals` gives in resolveResource.
	const activeEpoch = await resolveInvalidation(routeScope);
	const stripConditionals = pageFound || !!activeEpoch;
	return {
		resource: await fetchOriginResource({
			url,
			deviceType,
			method: request.method,
			headers: request.headers,
			stripValidators: stripConditionals,
			reason: 'render-timeout',
		}),
		renderNowStatus: 'timeout',
		stripConditionals,
	};
}

// Exported for tests, which drive the discovery mint end to end against a stubbed Target table.
//
// `onMiss` (see maybeSchedule) is told the cause this path decides — once, whatever happens:
//   uncacheable   a 200 that is not a prerender candidate (headers said not to cache it)
//   new           no Target: minted now, first render jittered across the route's interval
//   gated-entity  no Target, and the entity gate refused to mint one
//   unrendered    an active Target with no page for this device yet — waiting for a render
//   device        an active Target, but this device is not one it renders by default
//   suppressed    a Target the render verdict suppressed (it re-checks itself on its own schedule)
//   error         the read or the mint failed
export async function handlePageScheduling(resource, route, botName, onMiss = null) {
	let told = false;
	const tell = (cause) => {
		if (told) return;
		told = true;
		onMiss?.(cause);
	};
	try {
		if (!isPrerenderCandidate(resource)) tell('uncacheable');
		else {
			// resource.url is the origin-fetch URL built from the canonical half, so it is
			// already route-filtered; canonicalize idempotently ('*' keeps it as-is) so this
			// url-half equals the Target primary key.
			const canonicalUrl = canonicalizeUrl(resource.url, ['*']);

			// One row answers both questions the old shape needed two tables for: an ACTIVE
			// target is already in rotation, and a SUPPRESSED one is a render verdict saying
			// "stop re-creating me" (it re-checks itself on its own schedule). Only a URL with
			// no row at all is genuinely new.
			// `state` rides on the same point read (it tells a suppressed row from one in rotation), and so does
			// what a reopen needs: this read is the one that sees a gone target answering 200 again.
			const existingTarget = await Target.get({ id: canonicalUrl, select: [...REOPEN_SELECT] });
			if (existingTarget) {
				if (existingTarget.state === 'suppressed') {
					tell('suppressed');
					// A GET's 200 only, for the reason the gated-bot branch of `maybeSchedule` gives.
					if (isGoneSuppressed(existingTarget) && resource.method !== 'HEAD') {
						await maybeReopenGone({ url: canonicalUrl, target: existingTarget, via: 'traffic' });
					}
				} else if (resource.deviceType && !config.deviceTypes.default.includes(resource.deviceType)) tell('device');
				else tell('unrendered');
			} else {
				// THE ENTITY GATE (util/entityGate.js): a URL whose product already has a target in rotation
				// under another URL is not minted. Evaluated only here — traffic discovery — and only for a
				// URL with no row, so a sitemap or any other creation path never meets it. Inert unless the
				// route declares `entityPrefix`; under `ingress.entityGate.dryRun` it counts and mints anyway.
				const { mint } = await evaluateEntityGate({ url: canonicalUrl, route, botName });
				if (!mint) return tell('gated-entity');
				// No explicit time → Target.put jitters the first render across the interval,
				// so a crawl that discovers many URLs at once doesn't stampede.
				// Deliberately NO renderInterval: cadence is resolved at schedule time
				// (route > stored > default — see resolveRenderInterval). Stamping the
				// default here would freeze creation-time config into the row, which is
				// exactly what made interval config changes non-retroactive.
				await Target.put(canonicalUrl, {});
				tell('new');
			}
		}
	} catch (e) {
		tell('error');
		logger.error(e);
	}
}
