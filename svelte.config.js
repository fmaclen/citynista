import adapter from '@sveltejs/adapter-static';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';

/** @type {import('@sveltejs/kit').Config} */
const config = {
	// Consult https://svelte.dev/docs/kit/integrations
	// for more information about preprocessors
	preprocess: vitePreprocess(),

	kit: {
		// The host serves 404.html for unknown addresses.
		adapter: adapter({ fallback: '404.html' }),
		// `bun run check` type-checks the tests too.
		typescript: {
			config: (tsconfig) => {
				tsconfig.include.push('../e2e/**/*.ts', '../unit/**/*.ts');
			}
		}
	}
};

export default config;
