import { defineWorkersConfig } from '@cloudflare/vitest-pool-workers/config';

export default defineWorkersConfig({
	test: {
		poolOptions: {
			workers: {
				// Avoid starting all isolated runtimes at once on small CI runners.
				// D1 storage is still isolated per test by the Workers pool.
				singleWorker: true,
				wrangler: { configPath: './wrangler.jsonc' },
			},
		},
	},
});
