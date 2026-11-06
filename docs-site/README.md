# Shipkit docs — Holocron build

A standalone [Holocron](https://holocron.so/) build of the Shipkit documentation,
kept as the alternative to the default in-app fumadocs renderer.

It reads the **same** MDX from `../docs` (via `pagesDir` in `vite.config.ts`), so
there is no second copy of the content to keep in sync. `docs.jsonc` is generated
from that tree by `scripts/generate-holocron-nav.mjs` and is gitignored.

## Run it

```bash
cd docs-site
npm install
npm run dev     # http://localhost:5173
```

To serve it at `/docs` on the main app, point Shipkit at it:

```bash
DOCS_PROVIDER=holocron DOCS_HOLOCRON_URL=http://localhost:5173 bun dev
```

`next.config.ts` then rewrites `/docs` and `/docs/*` to this server and the
in-app fumadocs route stands down. See `src/config/docs-provider.ts`.

## Deploying

Holocron has **no static-export mode** — `vite build` emits an RSC server
(`dist/rsc/index.js`), so it needs a Node or Cloudflare Workers runtime:

```bash
npm run build
npm start        # node dist/rsc/index.js
```

Set `DOCS_HOLOCRON_URL` to that deployment's origin.

## Status

Both `npm run dev` and `npm run build` are green — 0 broken links, 0 broken
assets, 0 MDX errors across all 74 pages.

Holocron link-checks the content at build time, which fumadocs does not. That
check earned its keep: it found 15 genuinely broken links (`/contributing`,
`/integrations/infrastructure/aws-s3`, `/reference/snippets`, ...) that had been
broken silently under fumadocs. They are fixed. Worth re-running this build
after any docs change even if you ship the fumadocs provider.

## Caveats

- **Shipkit's app-wired MDX components do not exist here.** Holocron renders MDX
  with its own component set, so `<SiteName />`, `<SecretGenerator />`,
  `<AskAiButtons />` and `<FileTree />` will not resolve. No doc uses them today
  — keep it that way, or the holocron provider breaks.
- **Internal notes live in `docs-internal/`, not `docs/`.** Everything under
  `docs/` is published by both providers.
- Holocron is single-maintainer and pre-1.0, and this build is a required CI
  gate, so `@holocron.so/vite` is pinned to an exact version. Bump it
  deliberately.
- **A custom-URL-scheme link fails the build.** `isExternalUrl`
  (`@holocron.so/vite`, `src/lib/link-utils.ts`) only knows `https?:`, `mailto:`,
  `tel:` and `javascript:`. Anything else, such as the `claude-cli://` and
  `cursor://` deeplinks in `docs/getting-started/install-with-your-agent.mdx`, is
  collected as an internal link, resolved to a path (`claude-cli://open` becomes
  `/claude-cli:/open`) and reported as `no matching page found`. Write the href
  as an MDX expression, `href={"claude-cli://open?q=..."}`, which the collector
  skips because it only reads literal JSX attributes. A `knownPaths` entry also
  works, but only in the mangled resolved form (`"/claude-cli:/open"`), and
  `docs.jsonc` is generated, so prefer the expression. Unfixed upstream as of
  0.37.1 and `main` on 2026-10-17, verified by building both arms; the fix is one
  line, reusing the generic scheme test that package already applies to redirect
  destinations (`sync.ts`) and in `isRelativePageHref` (`normalize-mdx.ts`):
  `/^(?:[a-zA-Z][a-zA-Z\d+.-]*:|\/\/)/`. Not reported upstream (LAC-4099).
- **This is a separate npm project, so the root `overrides` do not reach it.**
  It has its own `package-lock.json`, while the root `package.json` `overrides`
  block only governs the root `bun.lock`. A root-only supply-chain pass silently
  skips this tree, which is how it ended up behind 28 of the repo's 29 open
  Dependabot alerts (LAC-4093). Transitive security pins therefore live in
  `docs-site/package.json` `overrides`, and `.github/dependabot.yml` lists
  `/docs-site` explicitly. When you pin a transitive package at the root, pin it
  here too, or confirm this tree does not pull it in.
