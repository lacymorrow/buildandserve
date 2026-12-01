# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Essential Development Commands

### Development Server

```bash
bun dev             # Start development server with Turbo
bun run dev:legacy  # Start development server without Turbo
bun run dev:https   # Start development server with HTTPS
bun run dev:all     # Start both dev server and workers
```

### Testing

```bash
bun run test           # Run all tests
bun run test:watch     # Run tests in watch mode
bun run test:coverage  # Run tests with coverage
bun run test:browser   # Run browser tests with Vitest
bun run test:node      # Run Node.js tests
bun run test:e2e       # Run Playwright E2E tests
```

### Linting & Type Checking

```bash
bun run lint           # Run all linting (Biome, ESLint, Prettier)
bun run lint:fix       # Fix all linting issues
bun run typecheck      # Run TypeScript type checking
```

`bun run lint:eslint` also runs [`@shadcn/lint`](https://github.com/shadcn-ui/lint), which checks
Tailwind v4 usage against Shipkit's design system (Button, Card, theme scale). It reports at
`warn`, not `error`, so it won't fail CI on its own. See [`docs/development/index.mdx`](./docs/development/index.mdx#design-system-lint-shadcnlint)
for the rules and where the contracts live in `eslint.config.mjs`.

**Biome warnings are ratcheted.** Every biome finding here is a warning, so `biome lint .` exits 0
and used to accept new ones without limit (509 → 531 in a month). `bun run lint` now ends with
`lint:ratchet`, which fails when any rule's count grows past `biome-baseline.json`. Counts may drop
freely, never rise. **Lowered a count? Run `bun run lint:ratchet --write` and commit the baseline**
with the change that earned it. Need a rule to grow? Prefer a `// biome-ignore lint/rule: <reason>`
on the line; raising the baseline needs a reason in the PR body. See
[`docs/development/ci-local-verify.mdx`](./docs/development/ci-local-verify.mdx#the-biome-warning-ratchet).

### Database Operations

```bash
bun run db:generate    # Generate Drizzle schema
bun run db:migrate     # Run database migrations
bun run db:push        # Push schema to a LOCAL dev database only; use db:migrate everywhere else
bun run db:studio      # Open Drizzle Studio
bun run db:reset       # Reset database (drop, migrate)
bun run db:seed        # Seed database with test data
```

### Build & Deployment

```bash
bun run build          # Build for production (same command Vercel runs)
bun run generate       # Regenerate providers, content manifests, docs images, fumadocs types
bun start              # Start production server
bun run analyze        # Analyze bundle size
```

### Doctor

```bash
bun run doctor         # Which features are on, waiting on a key, or off (reads .env.local then .env)
```

One table: feature, status (`on`, `waiting`, `off`), and the missing keys with a URL for where each comes from. `waiting` means some keys are set but not all, or a feature it depends on is off. Exit code is always 0; it is a report, not a gate. Every feature is declared once in `src/config/features-table.ts`; `features-config.ts` and the doctor both read that table, so add new features there.

## Architecture Overview

### Core Framework Stack

- **Next.js 16** with App Router - Full-stack React framework
- **TypeScript** - Type safety throughout
- **Tailwind CSS** - Utility-first styling
- **Shadcn/UI** - Component library built on Radix UI
- **Drizzle ORM** - Type-safe database operations
- **pnpm** - Package manager (`pnpm-lock.yaml`, `packageManager: pnpm@10.26.1`). Install with pnpm; never `bun install` here, it would write a second lockfile. `bun run <script>` is fine as a script runner, which is what the commands above use.

### Authentication & Authorization

- **NextAuth.js v5** - Core authentication system
- **Better Auth** - Alternative auth provider
- **Payload CMS** - User management for credentials auth
- **Multi-provider support** - OAuth (Google, GitHub, Discord), Magic Link, Credentials, Guest access
- **Role-based access control** - Admin and user roles

### Database & Data Layer

- **PostgreSQL** - Primary database
- **Drizzle ORM** - Database schema and queries
- **Schema prefix support** - Multi-tenant capable with `DB_PREFIX`
- **Comprehensive schema** - Users, payments, plans, API keys, teams, waitlists

### Content Management

- **Payload CMS v3** - Headless CMS with admin panel
- **Builder.io** - Visual page builder integration
- **MDX** - Rich content with React components
- **Fumadocs** - Documentation system

### Payment Processing

- **Multiple providers** - Stripe, Polar
- **Subscription management** - Plans, billing, webhooks
- **Usage-based billing** - Flexible pricing models

### Performance & Monitoring

- **Vercel Analytics** - Web analytics
- **PostHog** - Product analytics
- **OpenTelemetry** - Observability
- **Web Workers** - Background processing

## Key Architectural Patterns

### File Structure Convention

```
src/
├── app/                    # Next.js App Router
│   ├── (app)/             # Main app routes
│   ├── (authentication)/  # Auth pages
│   ├── (dashboard)/       # Protected routes
│   ├── (demo)/           # Demo pages
│   └── api/              # API routes
├── components/            # Reusable UI components
├── server/               # Server-side code
│   ├── actions/          # Server actions
│   ├── services/         # Business logic
│   └── db/              # Database layer
├── lib/                  # Utilities and configurations
└── content/             # Static content (MDX, JSON)
```

### Component Architecture

- **Atomic design** - Primitives → Blocks → Layouts → Pages
- **Server Components first** - Minimize client-side JavaScript
- **Named exports** - Prefer `export const Component = () => {}` over default exports
- **TypeScript interfaces** - Type all props and return values

### Server-Side Patterns

- **Server Actions** - Form handling and mutations (in `server/actions/`)
- **Services** - Business logic and data access (in `server/services/`)
- **Separation of concerns** - Actions call services, components use actions
- **Never use server actions for data fetching** - Use Server Components instead

### State Management

- **Server state** - React Server Components handle most state
- **Client state** - Minimal use of useState/useEffect
- **URL state** - Use `nuqs` for search parameters
- **Form state** - React Hook Form with Zod validation

### Feature Flag System

Shipkit uses environment variables for feature toggles:

- Features turn on when their env vars are present. Set `DISABLE_<FEATURE>=true` to force one off. Table: `src/config/features-table.ts`; evaluation: `src/config/features-config.ts`; report: `bun run doctor`
- Each enabled feature is exposed to the client as `NEXT_PUBLIC_FEATURE_<NAME>_ENABLED`, for example `NEXT_PUBLIC_FEATURE_BETTER_AUTH_ENABLED`, `NEXT_PUBLIC_FEATURE_AUTH_GITHUB_ENABLED`, `NEXT_PUBLIC_FEATURE_STRIPE_ENABLED`, `NEXT_PUBLIC_FEATURE_PAYLOAD_ENABLED`. The full list is in `src/env.ts`
- Auth: Auth.js v5 runs today; Better Auth is the chosen default and the switch is in progress. Both are detected (`NEXT_PUBLIC_FEATURE_AUTH_JS_ENABLED`, `NEXT_PUBLIC_FEATURE_BETTER_AUTH_ENABLED`)
- **Graceful degradation** - Features disable cleanly when not configured

## Critical Development Rules

### Code Style (Enforced by Cursor Rules)

- **File size limit** - Keep files under 500 lines
- **Naming conventions** - kebab-case files, PascalCase components, camelCase variables
- **Function style** - Arrow functions for components, function keyword for utilities
- **TypeScript** - Interfaces over types, no enums (use objects/maps)
- **Comments** - Explain "why" not "what", preserve existing comments

### Performance Requirements

- **Minimize client components** - Use 'use client' sparingly
- **Suspense boundaries** - Wrap client components with fallbacks
- **Image optimization** - Use Next.js Image with proper sizing
- **Bundle analysis** - Run `bun run analyze` before major changes

### Navigation Patterns

- **Prefer Link over router.push** - Use `src/components/primitives/link-with-transition`
- **Button-like links** - Use `<Link className={cn(buttonVariants(...))} ...>`
- **Multi-zone navigation** - Use anchor tags (`<a>`) for cross-zone links

### CI and Local Verification

GitHub Actions minutes are billed on this private repo, so the per-PR workflow (`.github/workflows/ci.yml`) is deliberately small: `typecheck`, `lint` and `test` jobs, nothing else. No production build, no e2e, no docs link check. The production build runs on the Vercel preview, so CI plus the preview is the gate; do not build locally.

- **Let CI and Vercel build it, not your machine** - push, open a draft PR, put `[preview]` in a commit message so Vercel builds a preview (a full production build), and read everything with one `gh pr checks`. Do not run `bun run verify`, `bun run build`, `build:vercel` or a project-wide `bun run typecheck` locally: the dev laptop has 16 GB and on 2026-11-30 agent builds and type checks pushed it into swap. Local is fine for lint, single test files, and a dev server you are actively QAing. `scripts/verify.sh` (typecheck, lint, unit and node tests, a production build, a `next start` smoke) is for when Lacy asks.
- **`verify` passes on `main`** - measured 2026-11-06 on `4c7354a8` (LAC-7078): `Result: PASS` end to end in 96s, with a warm `.next` cache making the build stage 9s of that. The LAC-7035 failures (one `next.config.ts` typecheck error, 7 unit files against moved modules) and the LAC-7049/LAC-7078 lint errors are all fixed, so read a FAIL as yours.
- **A bare `pnpm run typecheck` needs `src/lib/generated/`**, which is gitignored and written by `postinstall`, so after `pnpm install --ignore-scripts` it fails on 4 errors in `blog.ts` and `changelog.ts` that are not yours. Run `node scripts/prebuild-content.mjs`. `verify.sh` does this itself (LAC-7078).
- **PR checks** - `ci.yml` (`typecheck`, `lint`, `test`, read-only permissions, no secrets, cancels superseded runs) plus the Vercel checks below. The Vercel side (a preview deployment, Preview Comments, and `Deployment Check | smoke-test`, which `deployment-check.yml` runs from a `repository_dispatch` Vercel fires once a deployment is ready) only appears on a commit whose message contains `[preview]`; production always builds. `db-neon-branch-on-pr.yaml` also triggers on PRs, but every job skips while the `NEON_PROJECT_ID` repo variable is unset. Everything else in `.github/workflows/` is `workflow_dispatch`, a schedule, or an `@claude` mention.
- **`[skip ci]` and a `ci:full` label buy nothing here** - `ci.yml` has no skip or label gating, it always runs the three cheap jobs; the repo has no `ci:full` label and no workflow reads one; Vercel previews are opt-in: `vercel.json` runs `scripts/vercel-ignore-step.sh` as `ignoreCommand`, which builds production always and a preview only when a commit message contains `[preview]` (put it there to opt a PR in; otherwise the preview shows `Canceled by Ignored Build Step`, which is intended); and gitleaks is not configured in this repo at all, so there is no gitleaks run to skip or to compensate for locally.
- **Suspense and loading files** - never add `loading.tsx` or `<Suspense>` above a page that calls `notFound()`; the shell streams a 200 first (see `tests/node/app/no-loading-above-not-found.test.ts`).

### Database Best Practices

- **Use transactions** - `db.transaction()` for multi-operation changes
- **Avoid booleans** - Use timestamps instead (e.g., `activeAt` vs `isActive`)
- **Type safety** - All queries are type-safe through Drizzle
- **Error handling** - Wrap database operations in try-catch blocks

## Common Tasks

### Adding New Features

1. Check for existing environment variable feature flags
2. Add new feature flag if needed
3. Implement server action in `server/actions/`
4. Add service logic in `server/services/`
5. Create UI components following atomic design
6. Add tests for new functionality

### Database Schema Changes

1. Modify schema in `src/server/db/schema.ts`
2. Run `bun run db:generate` to create a migration in `src/migrations`, review it, and commit it
3. Run `bun run db:migrate` to apply changes (see docs/features/database.mdx, "Database migrations")
4. Update TypeScript types if needed

### Adding New Routes

1. Create route in appropriate `app/` directory
2. Follow route grouping conventions: `(app)`, `(dashboard)`, etc.
3. Use Server Components when possible
4. Add proper error and loading states

### Testing Strategy

- **Unit tests** - Vitest for utilities and components
- **Integration tests** - Test server actions and services
- **E2E tests** - Playwright for critical user flows
- **Run tests** - run the test files you touched (`bun run test <path>`) before committing; the full suite runs in CI, not locally

## Multi-Zone Architecture

Shipkit supports multi-zone deployments for scalable applications:

### Zone Structure

- **Main zone** - Core app functionality
- **Content zones** - `/docs`, `/blog`, `/ui`, `/tools`
- **Shared authentication** - Single sign-on across zones
- **Consistent design** - Shared component library

### Zone Development

Each zone is a full Shipkit installation with:

- `basePath` and `assetPrefix` configuration
- Environment variables for zone-specific settings
- Anchor tag navigation between zones
- Shared authentication state

## Environment Configuration

### Required for Basic Functionality

```env
DATABASE_URL=                 # PostgreSQL connection string
AUTH_SECRET=                  # Auth encryption key (or APP_SECRET to derive all secrets)
```

### Optional Feature Enablement

Features auto-enable when their env vars are set. No manual flags needed.

```env
AUTH_GITHUB_ID=              # + AUTH_GITHUB_SECRET → GitHub OAuth
STRIPE_SECRET_KEY=           # + STRIPE_PUBLISHABLE_KEY → Stripe payments
BUILDER_API_KEY=             # → Builder.io visual editing
RESEND_API_KEY=              # → Email (Resend)
OPENAI_API_KEY=              # → OpenAI
ANTHROPIC_API_KEY=           # → Anthropic
```

See `src/config/features-config.ts` for the complete flag detection logic.

## Troubleshooting

### Common Issues

- **Type errors** - read them from the CI check or the Vercel build log, then fix before proceeding
- **Linting failures** - Run `bun run lint:fix` to auto-fix issues
- **Database connection** - Check `DATABASE_URL` and run `bun run db:migrate`
- **Build failures** - read the Vercel build log first. Build locally (`bun run clean` then `bun run build`) only when the log can't explain it
- **Out of Memory (OOM) errors** - locally, trim large Server Component imports. On Vercel this was fixed on 2026-10-25 by `78f5023a`; a new one is worth investigating rather than redeploying. Read `errorCode` first (see the CI section above)

### Debug Commands

```bash
bun run deps:check             # Check for outdated dependencies
bun run check:metadata         # Validate site metadata
bun run check:performance      # Performance profiling
```

Always run `bun run lint` before committing changes. Type checking, the production build and the full test suite run in CI and on the Vercel preview, not on your machine (see the CI section).

## Scaffolding New ShipKit Sites

Use the ShipKit CLI to create new sites from this template. The CLI lives in its own repo: [lacymorrow/shipkit-cli](https://github.com/lacymorrow/shipkit-cli), published to npm as `create-shipkit-app` (the npm name `create-shipkit` is not ours).

### Using the CLI

```bash
# From anywhere — interactive
npm create shipkit-app@latest my-new-site

# Non-interactive (CI/agent)
npx create-shipkit-app my-new-site --yes
```

### Manual Steps (if CLI unavailable)

```bash
# 1. Create repo from template
gh repo create my-new-site --template shipkit-io/bones --clone --public
cd my-new-site

# 2. Add upstream remote. Bones is the root template; use lacymorrow/shipkit
#    instead if you created the repo from the ShipKit template.
git remote add upstream https://github.com/shipkit-io/bones.git

# 3. Graft upstream history
git fetch upstream
git merge upstream/main --allow-unrelated-histories --no-edit \
  -m "chore: graft upstream template history"

# 4. Install and run
bun install
cp .env.example .env
bun dev
```

### Syncing Upstream Changes

```bash
# Via CLI (creates PR branch)
npx create-shipkit-app sync --yes

# Via npm script (from within a ShipKit project)
bun run upstream:pull

# Direct merge (no PR)
npx create-shipkit-app sync --yes --direct
```

### CLI Development

The CLI is developed in [lacymorrow/shipkit-cli](https://github.com/lacymorrow/shipkit-cli) (Commander + @clack/prompts, tsup build).
