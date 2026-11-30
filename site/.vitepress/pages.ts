import { globSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = fileURLToPath(new URL("../../", import.meta.url)).split("\\").join("/");

const repository = JSON.parse(readFileSync(`${repoRoot}package.json`, "utf8")).repository.url as string;
export const github = repository.replace(/^git\+/, "").replace(/\.git$/, "");
export const base = "/";

/** `movedFrom` lists the routes the page had before. The build leaves a page at each that sends its visitors on. */
type Page = { label: string; source: string; route: string; sidebarSections?: boolean; movedFrom?: string[] };
type Section = { title: string; nav?: string; pages: Page[] };

export const home: Page = { label: "Home", source: "site/index.md", route: "" };

const sections: Section[] = [
  {
    title: "Start here",
    nav: "Guide",
    pages: [
      { label: "Overview", source: "README.md", route: "guide", sidebarSections: true },
      { label: "How it works", source: "docs/how-it-works.md", route: "how-it-works" },
      { label: "Benchmarks", source: "docs/benchmarks.md", route: "benchmarks", sidebarSections: true },
      { label: "Browser support", source: "docs/browser-support.md", route: "browser-support" },
    ],
  },
  {
    title: "Packages",
    nav: "Packages",
    pages: [
      { label: "docstore", source: "packages/docstore/README.md", route: "docstore", sidebarSections: true },
      { label: "kv", source: "packages/kv/README.md", route: "kv", sidebarSections: true },
    ],
  },
  {
    title: "Integrations",
    pages: [
      { label: "TanStack DB", source: "packages/tanstack-db/README.md", route: "tanstack-db", sidebarSections: true },
      { label: "Yjs", source: "packages/yjs/README.md", route: "yjs", sidebarSections: true },
      { label: "Automerge", source: "packages/automerge/README.md", route: "automerge", sidebarSections: true },
    ],
  },
  {
    title: "Internals",
    nav: "Internals",
    pages: [
      { label: "Engine design", source: "docs/design.md", route: "internals/design" },
      { label: "Manifest format", source: "docs/manifest-format.md", route: "internals/manifest-format" },
      { label: "SST file format", source: "docs/sst-format.md", route: "internals/sst-format" },
      { label: "Large values", source: "docs/large-values.md", route: "internals/large-values" },
      { label: "Reserve", source: "docs/reserve.md", route: "internals/reserve" },
    ],
  },
];

/** The blog's index, then its posts, newest first. Blog pages have a nav entry and no sidebar. */
const blog: Page[] = [
  { label: "Blog", source: "site/blog/index.md", route: "blog" },
  {
    label: "The pain and anguish of using OPFS",
    source: "site/blog/pain-and-anguish-of-using-opfs.md",
    route: "blog/pain-and-anguish-of-using-opfs",
    movedFrom: ["blog/things-i-didnt-know-about-browsers"],
  },
];

export const pages = [...sections.flatMap((s) => s.pages), ...blog];
export const everyPage = [home, ...pages];

export const url = (p: Page) => (p.route ? `/${p.route}/` : "/");

/** Every old route, with the address of the page that now answers for it. */
export const moved = everyPage.flatMap((p) => (p.movedFrom ?? []).map((route) => ({ route, to: url(p) })));

const bySource = new Map(everyPage.map((p) => [p.source, p]));
const byUrl = new Map(everyPage.map((p) => [url(p), p]));
export const pageOf = (source: string) => bySource.get(source);
export const pageAt = (siteUrl: string) => byUrl.get(siteUrl);
export const isBlog = (source: string) => blog.some((p) => p.source === source);

export const rewrites = Object.fromEntries(
  everyPage.map((p) => [p.source, p.route ? `${p.route}/index.md` : "index.md"]),
);

export const srcExclude = globSync("**/*.md", {
  cwd: repoRoot,
  exclude: (name: string) => name === "node_modules" || name.startsWith("."),
}).filter((f) => !bySource.has(f));

export const nav = [
  ...sections.filter((s) => s.nav).map((s) => ({ text: s.nav, link: url(s.pages[0]) })),
  { text: "Blog", link: url(blog[0]), activeMatch: `^${url(blog[0])}` },
];

type Heading = { level: number; text: string; slug: string };

export const sidebar = (headingsOf: (source: string) => Heading[]) =>
  sections.map((s) => ({
    text: s.title,
    items: s.pages.map((p) => {
      const items = p.sidebarSections
        ? headingsOf(p.source)
            .filter((h) => h.level === 2)
            .map((h) => ({ text: h.text, link: `${url(p)}#${h.slug}` }))
        : [];
      return { text: p.label, link: url(p), ...(items.length > 0 && { items, collapsed: true }) };
    }),
  }));

const siteDir = `${repoRoot}site`;
const watchedFiles = new Set(everyPage.map((p) => repoRoot + p.source));
const watchedDirs = new Set<string>();
for (const file of watchedFiles) {
  for (let d = dirname(file); d.length >= repoRoot.length - 1; d = dirname(d)) watchedDirs.add(d);
}

export function ignoredByWatcher(path: string): boolean {
  const p = path.split("\\").join("/");
  if (!p.startsWith(repoRoot)) return false;
  if (p === siteDir || p.startsWith(`${siteDir}/`)) return p.startsWith(`${siteDir}/.vitepress/dist`);
  return !watchedFiles.has(p) && !watchedDirs.has(p);
}
