import { plugin } from 'bun';
import { compileModule } from 'svelte/compiler';

// The editor's graph (.svelte.ts modules, with runes) compiled as the app
// compiles it, so tests can edit a live Graph.
plugin({
	name: 'svelte modules',
	setup(build) {
		build.onLoad({ filter: /\.svelte\.ts$/ }, async ({ path }) => {
			const ts = new Bun.Transpiler({ loader: 'ts' }).transformSync(await Bun.file(path).text());
			return { contents: compileModule(ts, { filename: path }).js.code, loader: 'js' };
		});
	}
});
