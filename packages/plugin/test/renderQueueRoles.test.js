import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

/** Which roles may call each `/render_queue` action. */

const SUPER_USER = { username: 'admin', role: { role: 'super_user', permission: { super_user: true } } };
const WORKER = { username: 'renderer', role: { role: 'render_worker', permission: { super_user: false } } };
const OTHER = { username: 'analyst', role: { role: 'read_only', permission: { super_user: false } } };

let RenderQueue;
const reached = [];

before(async () => {
	globalThis.Resource = class {
		getContext() {
			return this.context;
		}
	};
	globalThis.server = { hostname: 'test-node', nodes: [], config: { http: { port: 9926 } }, recordAnalytics() {} };
	globalThis.logger = { debug() {}, info() {}, warn() {}, error() {} };
	globalThis.databases = {
		coordination: {
			SharedBuffer: { primaryStore: { getUserSharedBuffer: (_k, b) => b, tryLock: () => true, unlock() {} } },
		},
		probe_state: { ProbeState: class {}, RenderExpectation: class {} },
		render_service: { Target: class {}, QueueControl: class {}, QueueStatus: class {} },
		render_schedule: { RenderSchedule: class {} },
		page_cache: { PrerenderedPage: class {} },
	};
	({ RenderQueue } = await import('../src/resources/RenderQueue.js'));
	for (const [action, method] of [
		['claim', 'claim'],
		['job_result', 'processJobResult'],
		['pause', 'pause'],
		['resume', 'resume'],
	]) {
		RenderQueue[method] = async () => {
			reached.push(action);
			return `${action} ran`;
		};
	}
});

beforeEach(() => {
	reached.length = 0;
});

const post = (action, user) => {
	const resource = new RenderQueue();
	resource.context = { user, headers: new Map() };
	return resource.post({ id: action }, {});
};

const assertRefused = async (action, user, status) => {
	const response = await post(action, user);
	assert.ok(response instanceof Response, `${action}: refused`);
	assert.equal(response.status, status, action);
	assert.ok((await response.json()).error);
	assert.deepEqual(reached, [], `${action}: the work was never reached`);
};

test('no user is 401', async () => {
	for (const action of ['claim', 'job_result', 'pause', 'resume']) await assertRefused(action, undefined, 401);
});

test('any other role is 403', async () => {
	for (const action of ['claim', 'job_result', 'pause', 'resume']) await assertRefused(action, OTHER, 403);
});

test('render_worker claims and posts results; pause and resume take a super_user', async () => {
	assert.equal(await post('claim', WORKER), 'claim ran');
	assert.equal(await post('job_result', WORKER), 'job_result ran');
	reached.length = 0;
	await assertRefused('pause', WORKER, 403);
	await assertRefused('resume', WORKER, 403);
});

test('a super_user may call every action', async () => {
	for (const action of ['claim', 'job_result', 'pause', 'resume']) {
		assert.equal(await post(action, SUPER_USER), `${action} ran`);
	}
});
