import { config } from '../config.js';

/** The Harper role the render fleet signs in with. */
export const RENDER_WORKER_ROLE = 'render_worker';

export const isSuperUser = (user) => !!user?.role?.permission?.super_user;

export const isRenderWorker = (user) => isSuperUser(user) || user?.role?.role === RENDER_WORKER_ROLE;

/** Is the parsed `url` on a host this deployment serves? An empty `domains` allows every host. */
export const isServedUrl = (url) =>
	(url.protocol === 'https:' || url.protocol === 'http:') &&
	(config.domains.length === 0 || config.domains.includes(url.hostname.replace(/\.$/, '')));
