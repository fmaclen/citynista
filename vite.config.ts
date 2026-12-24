import adapter from '@sveltejs/adapter-static';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ mode }) => {
	const env = loadEnv(mode, process.cwd(), '');
	return {
		plugins: [
			tailwindcss(),
			sveltekit({
				preprocess: vitePreprocess(),

				// The host serves 404.html for unknown addresses.
				adapter: adapter({ fallback: '404.html' })
			})
		],
		server: {
			host: '127.0.0.1',
			port: Number(env.PORT) || 5173,
			strictPort: true,
			allowedHosts: ['.ts.net'],
			watch: {
				usePolling: true,
				interval: 300
			}
		},
		preview: { host: '127.0.0.1', port: Number(env.PREVIEW_PORT) || 4173, strictPort: true }
	};
});
