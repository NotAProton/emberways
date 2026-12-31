import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/edge/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "emberways",
		compatibilityDate: "2026-12-01",
		entrypoint,
		assets: {
			// Only the page itself runs the Worker first (it injects the visitor's city).
			// Fonts and the search index are plain static assets.
			runWorkerFirst: ["/"],
		},
		cache: {
			enabled: true,
			// Road tiles are versioned by URL, so a deploy must not empty the cache.
			crossVersionCache: true,
		},
		exports: {
			// The front door answers per visitor and must never be served from cache.
			default: exports.worker({ cache: { enabled: false } }),
			Tiles: exports.worker({ cache: { enabled: true } }),
		},
		env: {
			ASSETS: bindings.assets(),
		},
		observability: { enabled: true, headSamplingRate: 0.1 },
	},
});
