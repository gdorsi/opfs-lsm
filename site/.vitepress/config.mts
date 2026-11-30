import { createReadStream, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vitepress";
import { checkSite, githubSlug, headingsOf, linkRule, outlineOf, unregistered } from "./links.ts";
import { docRules } from "./markdown.ts";
import { base, github, ignoredByWatcher, isBlog, moved, nav, pageOf, rewrites, sidebar, srcExclude } from "./pages.ts";

const vitepressRequire = createRequire(import.meta.resolve("vitepress"));

const demoDir = fileURLToPath(new URL("./dist/demo", import.meta.url));
const demoTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".wasm": "application/wasm",
};

/**
 * The live demo on the home page is a second build, emitted into the site's output (`pnpm demo`). The build and the
 * preview find it there. The dev server has no output, so this serves it from the same folder.
 */
const serveDemo: Plugin = {
  name: "opfs-lsm-demo",
  configureServer(server) {
    server.middlewares.use(`${base}demo`, (req, res, next) => {
      const path = normalize(decodeURIComponent((req.url ?? "/").split(/[?#]/)[0]!));
      const file = join(demoDir, path.endsWith("/") ? `${path}index.html` : path);
      if (!file.startsWith(demoDir) || !existsSync(file) || !statSync(file).isFile()) return next();
      res.setHeader("content-type", demoTypes[extname(file)] ?? "application/octet-stream");
      createReadStream(file).pipe(res);
    });
  },
};

/** The page left at an old address. It keeps the visitor's query and fragment, and names the new address as canonical. */
const movedPage = (to: string) =>
  `<!doctype html><meta charset="utf-8"><title>This page has moved</title><link rel="canonical" href="${to}">` +
  `<script>location.replace(${JSON.stringify(to)} + location.search + location.hash)</script>` +
  `<meta http-equiv="refresh" content="0; url=${to}"><p>This page has moved to <a href="${to}">${to}</a>.</p>\n`;

export default ({ command }: { command: string }) => {
  checkSite();
  return defineConfig({
    title: "opfs-lsm",
    description: "A key-value store for the browser, on OPFS and IndexedDB.",
    base,
    // The landing page is always dark and has no navbar. This sets both before the first paint. The default theme
    // adds `hide-nav` only after it hydrates, which moves the painted page up by the navbar's height.
    // It also keeps what the demo's frame posts before the page's scripts run, for `HomeDemo.vue` to read.
    head: [
      ["link", { rel: "icon", type: "image/svg+xml", href: `${base}favicon.svg` }],
      ["link", { rel: "apple-touch-icon", href: `${base}apple-touch-icon.png` }],
      [
        "script",
        {},
        `if (${JSON.stringify([base, `${base}index.html`])}.includes(location.pathname)) {
  document.documentElement.classList.add("dark", "hide-nav");
  window.__demoMessages = [];
  addEventListener("message", (e) => window.__demoMessages?.push(e));
}`,
      ],
    ],
    srcDir: "..",
    srcExclude,
    rewrites,
    vite: {
      plugins: [serveDemo],
      // The illustrations are React components (site/stageshow), mounted by a Vue wrapper.
      esbuild: { jsx: "automatic", jsxImportSource: "react", jsxDev: false },
      // Scan the illustrations at startup so React is pre-bundled. Found later, the dev server re-bundles it and
      // serves the old copy as 504. The root is the repo, so the scan names the site's files.
      optimizeDeps: { entries: ["site/.vitepress/theme/**/*.vue", "site/stageshow/**/*.tsx"] },
      server: { watch: { ignored: [ignoredByWatcher] } },
      resolve: {
        alias: [
          { find: /^vue$/, replacement: vitepressRequire.resolve("vue/dist/vue.runtime.esm-bundler.js") },
          { find: /^vue\/server-renderer$/, replacement: vitepressRequire.resolve("vue/server-renderer") },
        ],
      },
    },
    markdown: {
      anchor: { slugify: githubSlug },
      config: (md) => {
        linkRule(command === "build")(md);
        docRules(md);
      },
    },
    // An inline script waits for the stylesheets before it, and the parser waits for the script. With the stylesheets
    // last in the head, the parser reaches the body, and the home page's demo frame, while they download.
    transformHtml(html) {
      const sheets = html.match(/<link rel="preload stylesheet"[^>]*>\n?/g) ?? [];
      return sheets.reduce((page, sheet) => page.replace(sheet, ""), html).replace("</head>", `${sheets.join("")}</head>`);
    },
    transformPageData(page) {
      if (pageOf(page.filePath)?.route) page.frontmatter.outline ??= outlineOf(page.filePath);
      // A blog page is not part of the docs: it shows no docs sidebar, no edit link, and no link to a next docs page.
      if (isBlog(page.filePath)) page.frontmatter = { sidebar: false, editLink: false, prev: false, next: false, ...page.frontmatter };
    },
    buildEnd(site) {
      unregistered(site.pages);
      // The host serves files only, so a page that moved leaves a page behind that sends the visitor on.
      for (const { route, to } of moved) {
        mkdirSync(join(site.outDir, route), { recursive: true });
        writeFileSync(join(site.outDir, route, "index.html"), movedPage(to));
      }
    },
    themeConfig: {
      nav,
      sidebar: sidebar(headingsOf),
      search: { provider: "local" },
      editLink: { pattern: `${github}/edit/main/:path`, text: "Edit this page on GitHub" },
      socialLinks: [{ icon: "github", link: github }],
    },
  });
};
