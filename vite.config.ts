import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig, type Plugin } from "vite";
import { ORIGIN, PLACES, type Place } from "./src/shared/places.ts";

/** Fills in the site's address and writes the files crawlers ask for. */
function forCrawlers(): Plugin {
  const link = (p: Place) => `<li><a href="/in/${p.slug}">${p.name}</a></li>`;
  return {
    name: "for-crawlers",
    transformIndexHtml: (html) =>
      html.replaceAll("%ORIGIN%", ORIGIN).replace("<!-- cities -->", () => PLACES.map(link).join("\n")),
    generateBundle() {
      if (this.environment.name !== "client") return;
      const urls = ["/", "/about", ...PLACES.map((p) => `/in/${p.slug}`)];
      const source = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((u) => `<url><loc>${ORIGIN}${u}</loc></url>`).join("\n")}
</urlset>
`;
      this.emitFile({ type: "asset", fileName: "sitemap.xml", source });
      this.emitFile({ type: "asset", fileName: "robots.txt", source: `User-agent: *\nAllow: /\n\nSitemap: ${ORIGIN}/sitemap.xml\n` });
    },
  };
}

/**
 * Puts the script and stylesheet inside the page. The whole app is smaller than most
 * hero images, so one round trip beats three on a slow connection.
 */
function inlineEntry(): Plugin {
  return {
    name: "inline-entry",
    apply: "build",
    enforce: "post",
    applyToEnvironment: (env) => env.name === "client",
    generateBundle(_, bundle) {
      const page = bundle["index.html"];
      if (page?.type !== "asset") return;
      let html = String(page.source);
      for (const [file, item] of Object.entries(bundle)) {
        const path = file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        if (item.type === "chunk" && item.isEntry) {
          html = html.replace(new RegExp(`<script[^>]*src="/${path}"[^>]*></script>`), "");
          const code = item.code.replace(/<\/script/g, "<\\/script");
          html = html.replace("</body>", () => `<script type="module">${code}</script>\n</body>`);
          delete bundle[file];
        } else if (file.endsWith(".css") && item.type === "asset") {
          html = html.replace(new RegExp(`<link[^>]*href="/${path}"[^>]*>`), () => `<style>${item.source}</style>`);
          delete bundle[file];
        }
      }
      page.source = html;
    },
  };
}

// The search index is generated, not committed. Make sure a fresh clone has one.
if (!existsSync(new URL("./public/c/index.json", import.meta.url))) {
  execFileSync(process.execPath, ["scripts/build-cities.ts"], { cwd: import.meta.dirname, stdio: "inherit" });
}

export default defineConfig({
  build: { target: "es2023", modulePreload: false, assetsInlineLimit: 0 },
  worker: { format: "es" },
  environments: { client: { build: { rollupOptions: { input: ["index.html", "about.html"] } } } },
  plugins: [cloudflare(), forCrawlers(), inlineEntry()],
});
