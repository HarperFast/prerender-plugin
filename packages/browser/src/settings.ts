/**
 * Runtime settings for the prerender browser — the single configuration surface.
 *
 * The package reads NO environment variables; everything is supplied as JS options
 * to `startWorker(options)` (see index.ts), which calls `applySettings()` to resolve
 * them over the built-in defaults into the live `settings` object that the rest of
 * the modules read lazily. Consumers (e.g. a render-service deployment) source these
 * however they like — env, file, hardcoded — and pass them in.
 */

import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LaunchOptions } from 'puppeteer';
import { loadConfig, mergeConfig } from './config.js';
import type { DeepPartial, PrerenderConfig } from './config.js';

export type ResourceCacheOptions = {
	/** Disable the on-disk resource cache entirely. */
	enabled?: boolean;
	dir?: string;
	maxEntryBytes?: number;
	maxTotalBytes?: number;
	maxTtlMs?: number;
	/** Cache responses marked `cache-control: private` (a dedicated renderer is the end user). */
	allowPrivate?: boolean;
};

export type BrowserOptions = {
	/** Harper connection + identity (required). */
	harper: {
		mqttOrigin: string;
		user: string;
		pass: string;
		workerId: string;
	};
	/** Port the render-queue HTTP API is served on (default 9926). */
	queuePort?: number;
	/** Shared origin-bypass header/token — must match the plugin's `securityToken`. */
	bypass?: { header?: string; token?: string };
	/** Rendering config: a (deep) partial object merged over defaults, or a path to a JSON file. */
	config?: DeepPartial<PrerenderConfig> | string;
	/** Max concurrent page renders (default: ~half the CPUs). */
	concurrency?: number;
	/** Max render starts per second (default 8). */
	rps?: number;
	/** Jobs claimed per batch (default: concurrency * 2). */
	jobClaimLimit?: number;
	/** Pages a browser renders before being retired and replaced (default 200). */
	browserExpirationThreshold?: number;
	/** Render each page in a fresh incognito context (default true). */
	incognitoPages?: boolean;
	/** Encoding used when posting rendered HTML back (default 'gzip'). */
	contentEncoding?: string;
	/**
	 * Per-host claim/result backoff + circuit-breaker tuning. When a Harper host has
	 * no work (empty claim) the consumer waits `idleMs` before re-polling it; when it
	 * returns 503/429/502/504 or is unreachable, the host is circuit-broken with an
	 * exponential, jittered backoff between `minMs` and `maxMs`. A `Retry-After` header
	 * is honored when present (capped). All values are milliseconds except `resultRetries`.
	 */
	backoff?: {
		/** Delay before re-polling a host that reported empty/no work (default 15000). */
		idleMs?: number;
		/** Base circuit backoff on the first 503/unreachable (default 1000). */
		minMs?: number;
		/** Circuit backoff cap (default 30000). */
		maxMs?: number;
		/** Re-poll delay when a host reports `paused` (default 30000). */
		pausedMs?: number;
		/** Cap on the idle sleep between poll re-evaluations (default 60000). */
		maxIdleMs?: number;
		/** Max `job_result` POST retries on 503/5xx/network before dropping (default 3). */
		resultRetries?: number;
	};
	/**
	 * Render on fewer slots while the origin is failing this worker's navigations (OriginBackoff.ts). Each
	 * `windowMs`, a window of at least `minNavigations` navigations of which at least `failureShare` failed (a
	 * navigation that threw, or a 408, 429 or 5xx document) HALVES the share of `concurrency` in use, and of
	 * `jobClaimLimit`; a healthy window adds `recoverStep` of it back. Never fewer than one slot.
	 */
	originBackoff?: {
		/** Default true. */
		enabled?: boolean;
		/** Judging window, ms (default 60000). */
		windowMs?: number;
		/** Navigations a window needs before it can cut slots (default 10). */
		minNavigations?: number;
		/** Share of a window's navigations that failed at which slots are cut, 0 to 1 (default 0.5). */
		failureShare?: number;
		/** Share of the full concurrency added back per healthy window, 0 to 1 (default 0.25). */
		recoverStep?: number;
		/**
		 * A navigation whose document took at least this long, ms, counts as slow, and slow ones count with the
		 * failed ones. Default: half of `navigation.navigationTimeoutMs`, or of `navigation.renderBudgetMs` when
		 * there is no navigation cap. 0 counts no navigation as slow.
		 */
		slowMs?: number;
	};
	/** Chrome launch flags (default: a hardened headless set). */
	chromeArgs?: string[];
	/**
	 * Per-browser DNS overrides: a map of hostname → IP that composes Chrome's
	 * `--host-resolver-rules` flag (`MAP <host> <ip>`), appended to `chromeArgs`. Chrome
	 * connects to the given IP but keeps the original Host header and TLS SNI, so the
	 * certificate still validates — the mechanism for pointing renders at a CDN
	 * staging edge (or any alternate origin) without touching `/etc/hosts`. Ignored when
	 * `browserLaunchOptions` is supplied (that fully owns the launch args). Default none.
	 */
	hostResolverRules?: Record<string, string>;
	/** Full Puppeteer launch options — overrides the default built from `chromeArgs`. */
	browserLaunchOptions?: LaunchOptions;
	/** On-disk shared sub-resource (script/stylesheet) cache. */
	resourceCache?: ResourceCacheOptions;
};

export type ResolvedBackoff = {
	idleMs: number;
	minMs: number;
	maxMs: number;
	pausedMs: number;
	maxIdleMs: number;
	resultRetries: number;
};

export type ResolvedOriginBackoff = {
	enabled: boolean;
	windowMs: number;
	minNavigations: number;
	failureShare: number;
	recoverStep: number;
	/** Null: derived from the navigation timeouts when read (OriginBackoff.ts `slowDocumentMs`). */
	slowMs: number | null;
};

export type ResolvedResourceCache = {
	enabled: boolean;
	dir: string;
	maxEntryBytes: number;
	maxTotalBytes: number;
	maxTtlMs: number;
	allowPrivateResponses: boolean;
};

export type Settings = {
	harper: { mqttOrigin: string; user: string; pass: string; workerId: string };
	queuePort: number;
	bypass: { header: string; token: string };
	config: PrerenderConfig;
	concurrency: number;
	rps: number;
	jobClaimLimit: number;
	browserExpirationThreshold: number;
	incognitoPages: boolean;
	contentEncoding: string;
	chromeArgs: string[];
	hostResolverRules: Record<string, string>;
	browserLaunchOptions?: LaunchOptions;
	resourceCache: ResolvedResourceCache;
	backoff: ResolvedBackoff;
	originBackoff: ResolvedOriginBackoff;
};

const DEFAULT_CHROME_ARGS = [
	'--no-sandbox',
	'--disable-setuid-sandbox',
	'--disable-renderer-backgrounding',
	'--disable-background-timer-throttling',
	'--disable-features=BackForwardCache',
	'--disable-gpu',
	'--disable-software-rasterizer',
	'--disk-cache-size=1073741824',
	'--media-cache-size=268435456',
	'--renderer-process-limit=64',
	'--no-first-run',
	'--no-default-browser-check',
	'--js-flags=--max-old-space-size=768',
];

/**
 * Compose Chrome's `--host-resolver-rules` flag from a hostname → IP map, or return
 * null when there are no (valid) rules. Entries with an empty host or IP are dropped.
 * Multiple rules are comma-joined, e.g. `--host-resolver-rules=MAP a 1.1.1.1,MAP b 2.2.2.2`.
 *
 * Values are trimmed and must not contain whitespace or commas — those are the flag's
 * own separators, so a stray one would silently corrupt the grammar (e.g. an IP of
 * `1.1.1.1,MAP * 2.2.2.2` injects a second wildcard rule remapping every host). A bad
 * entry throws at resolve time (startup) rather than mis-pointing renders. Legitimate
 * values — wildcards (`*.example.com`), `host:port`, IPv6 literals — contain neither.
 */
export const composeHostResolverRulesArg = (rules?: Record<string, string>): string | null => {
	const maps: string[] = [];
	for (const [rawHost, rawIp] of Object.entries(rules ?? {})) {
		const host = rawHost.trim();
		const ip = (rawIp ?? '').trim();
		if (!host || !ip) continue; // unset entry — skip
		if (/[\s,]/.test(host) || /[\s,]/.test(ip)) {
			throw new Error(
				`hostResolverRules: entry "${host}" → "${ip}" is invalid — host and IP must not contain whitespace or commas`
			);
		}
		maps.push(`MAP ${host} ${ip}`);
	}
	return maps.length ? `--host-resolver-rules=${maps.join(',')}` : null;
};

/**
 * `originBackoff` over its defaults. A value that would make the backoff misbehave (a share outside 0..1, a
 * window under a second) throws at startup rather than quietly cutting a fleet to one slot or never cutting it.
 */
const resolveOriginBackoff = (
	options: BrowserOptions['originBackoff'],
	defaults: ResolvedOriginBackoff
): ResolvedOriginBackoff => {
	const resolved = {
		...defaults,
		...Object.fromEntries(Object.entries(options ?? {}).filter(([, v]) => v !== undefined)),
	};
	const share = (name: 'failureShare' | 'recoverStep') => {
		const value = resolved[name];
		if (!(typeof value === 'number' && value > 0 && value <= 1)) {
			throw new Error(`originBackoff.${name} must be a number in (0, 1], got ${String(value)}`);
		}
	};
	share('failureShare');
	share('recoverStep');
	if (!(resolved.windowMs >= 1000))
		throw new Error(`originBackoff.windowMs must be at least 1000, got ${resolved.windowMs}`);
	if (!(Number.isInteger(resolved.minNavigations) && resolved.minNavigations >= 1)) {
		throw new Error(`originBackoff.minNavigations must be a positive integer, got ${resolved.minNavigations}`);
	}
	if (
		resolved.slowMs !== null &&
		!(typeof resolved.slowMs === 'number' && Number.isFinite(resolved.slowMs) && resolved.slowMs >= 0)
	) {
		throw new Error(`originBackoff.slowMs must be a number of ms, 0 or more, got ${String(resolved.slowMs)}`);
	}
	return resolved as ResolvedOriginBackoff;
};

const defaultConcurrency = () => Math.max(1, Math.floor((cpus().length - 3) / 2));

const defaults = (): Settings => ({
	harper: { mqttOrigin: '', user: '', pass: '', workerId: '' },
	queuePort: 9926,
	bypass: { header: 'x-harper-renderer-bypass', token: '' },
	config: mergeConfig(),
	concurrency: defaultConcurrency(),
	rps: 8,
	jobClaimLimit: 0, // resolved from concurrency in applySettings
	browserExpirationThreshold: 200,
	incognitoPages: true,
	contentEncoding: 'gzip',
	chromeArgs: DEFAULT_CHROME_ARGS,
	hostResolverRules: {},
	browserLaunchOptions: undefined,
	resourceCache: {
		enabled: true,
		dir: join(tmpdir(), 'render-service-cache'),
		maxEntryBytes: 20 * 1024 * 1024,
		maxTotalBytes: 8 * 1024 * 1024 * 1024,
		maxTtlMs: 30 * 24 * 60 * 60 * 1000,
		allowPrivateResponses: true,
	},
	backoff: {
		idleMs: 15000,
		minMs: 1000,
		maxMs: 30000,
		pausedMs: 30000,
		maxIdleMs: 60000,
		resultRetries: 3,
	},
	originBackoff: {
		enabled: true,
		windowMs: 60000,
		minNavigations: 10,
		failureShare: 0.5,
		recoverStep: 0.25,
		slowMs: null,
	},
});

// The live settings (stable reference; mutated in place by applySettings so existing
// `import { settings }` references keep seeing the resolved values).
export const settings: Settings = defaults();

/** Options accepted by `resolveSettings` — `BrowserOptions` with an optional/partial harper block,
 *  so an off-queue one-shot render (`renderOnce`) can resolve config/bypass without a connection. */
export type ResolvableOptions = Omit<BrowserOptions, 'harper'> & { harper?: Partial<BrowserOptions['harper']> };

export type ResolveOptions = {
	/**
	 * Require a complete Harper connection block (default true). `startWorker` needs one to claim
	 * jobs and POST results; a single off-queue render (`renderOnce`) never touches MQTT/the queue —
	 * the render path reads only settings.config/bypass/cache — so it resolves with `false`.
	 */
	requireHarper?: boolean;
};

/**
 * Resolve `options` over the defaults into the live `settings` and return it. With
 * `requireHarper` (the default), throws if a Harper connection field is missing. `applySettings`
 * below is the public, always-require wrapper used by `startWorker`; `renderOnce` calls this
 * directly with `{ requireHarper: false }`.
 */
export const resolveSettings = (
	options: ResolvableOptions,
	{ requireHarper = true }: ResolveOptions = {}
): Settings => {
	if (!options || typeof options !== 'object') {
		throw new Error('startWorker: an options object is required');
	}
	const harper = options.harper;
	if (requireHarper) {
		for (const field of ['mqttOrigin', 'user', 'pass', 'workerId'] as const) {
			if (!harper?.[field]) throw new Error(`startWorker: harper.${field} is required`);
		}
	}

	const fresh = defaults();
	// Merge over the empty-string defaults so a partial/absent harper block leaves the missing
	// fields '' (never undefined) — any future settings.harper read then fails loudly instead of
	// silently pointing somewhere unexpected.
	fresh.harper = { ...fresh.harper, ...(harper ?? {}) };
	fresh.queuePort = options.queuePort ?? fresh.queuePort;
	fresh.bypass = {
		header: options.bypass?.header ?? fresh.bypass.header,
		token: options.bypass?.token ?? fresh.bypass.token,
	};
	fresh.config = typeof options.config === 'string' ? loadConfig(options.config) : mergeConfig(options.config ?? {});
	fresh.concurrency = options.concurrency ?? fresh.concurrency;
	fresh.rps = options.rps ?? fresh.rps;
	// Claim at most what this worker can actually render at once. Over-claiming (the old
	// concurrency*2) made one worker grab jobs it couldn't start and hold them leased-idle,
	// starving other renderers of a burst and doubling the per-claim lease-write transaction.
	fresh.jobClaimLimit = options.jobClaimLimit ?? fresh.concurrency;
	fresh.browserExpirationThreshold = options.browserExpirationThreshold ?? fresh.browserExpirationThreshold;
	fresh.incognitoPages = options.incognitoPages ?? fresh.incognitoPages;
	fresh.contentEncoding = options.contentEncoding ?? fresh.contentEncoding;
	// Append the composed --host-resolver-rules flag onto the base args (custom or default)
	// so a host→IP override doesn't require re-declaring the hardened default flag set.
	fresh.hostResolverRules = { ...(options.hostResolverRules ?? {}) };
	const baseChromeArgs = options.chromeArgs ?? DEFAULT_CHROME_ARGS;
	const hostResolverArg = composeHostResolverRulesArg(fresh.hostResolverRules);
	fresh.chromeArgs = hostResolverArg ? [...baseChromeArgs, hostResolverArg] : [...baseChromeArgs];
	fresh.browserLaunchOptions = options.browserLaunchOptions;
	fresh.resourceCache = {
		enabled: options.resourceCache?.enabled ?? fresh.resourceCache.enabled,
		dir: options.resourceCache?.dir ?? fresh.resourceCache.dir,
		maxEntryBytes: options.resourceCache?.maxEntryBytes ?? fresh.resourceCache.maxEntryBytes,
		maxTotalBytes: options.resourceCache?.maxTotalBytes ?? fresh.resourceCache.maxTotalBytes,
		maxTtlMs: options.resourceCache?.maxTtlMs ?? fresh.resourceCache.maxTtlMs,
		allowPrivateResponses: options.resourceCache?.allowPrivate ?? fresh.resourceCache.allowPrivateResponses,
	};
	fresh.backoff = {
		idleMs: options.backoff?.idleMs ?? fresh.backoff.idleMs,
		minMs: options.backoff?.minMs ?? fresh.backoff.minMs,
		maxMs: options.backoff?.maxMs ?? fresh.backoff.maxMs,
		pausedMs: options.backoff?.pausedMs ?? fresh.backoff.pausedMs,
		maxIdleMs: options.backoff?.maxIdleMs ?? fresh.backoff.maxIdleMs,
		resultRetries: options.backoff?.resultRetries ?? fresh.backoff.resultRetries,
	};
	fresh.originBackoff = resolveOriginBackoff(options.originBackoff, fresh.originBackoff);

	Object.assign(settings, fresh);
	return settings;
};

/**
 * Public settings resolver — same behavior as before: resolve `options` over the defaults and
 * throw if the Harper connection block is incomplete. Used by `startWorker`.
 */
export const applySettings = (options: BrowserOptions): Settings => resolveSettings(options, { requireHarper: true });

/**
 * The Puppeteer launch options a render worker uses by default — shared by `startWorker` and
 * `renderOnce` so the two can't drift on Chrome flags/timeouts. `args` reads the resolved
 * `settings.chromeArgs` (incl. any composed `--host-resolver-rules`), so call this AFTER
 * `applySettings`/`resolveSettings`.
 */
export const defaultLaunchOptions = (): LaunchOptions => ({
	timeout: 20000,
	protocolTimeout: 50000,
	headless: 'shell',
	ignoreDefaultArgs: ['--disable-dev-shm-usage'],
	args: settings.chromeArgs,
});

/**
 * Launch options for the long-lived worker's browser: the consumer's options (or the defaults)
 * plus, when the worker owns process signals, puppeteer's own signal handlers turned OFF.
 *
 * Those handlers close Chrome the moment SIGTERM/SIGHUP lands — and `process.exit(130)` on
 * SIGINT — which races the worker's graceful drain: in-flight renders die mid-evaluate
 * ("Attempted to use detached Frame" / "Target closed"), their results are lost, and the
 * page-close handlers then fail to dispose their browser contexts. The worker closes the browser
 * itself (`destroy()`, with a SIGKILL fallback, plus `killBrowsersSync()` on forced exits), so
 * disabling them orphans nothing. They're applied LAST so a consumer-supplied `handleSIGTERM`
 * can't silently reinstate the race; when the embedding app owns signals we don't touch them,
 * since there puppeteer's handlers may be the only teardown.
 */
export const workerLaunchOptions = (ownsSignals: boolean): LaunchOptions => ({
	...(settings.browserLaunchOptions ?? defaultLaunchOptions()),
	...(ownsSignals ? { handleSIGTERM: false, handleSIGINT: false, handleSIGHUP: false } : {}),
});
