# Plan 020: Per-feature exercisability audit (shipkit)

> **Audit, not a change plan.** Nothing in here edits behavior. The output is
> the table in "Findings", the ranked list in "Ranked gaps", and one
> recommendation about `bun run doctor`. Writing the missing tests and routes
> is explicitly out of scope; this is the document that produces that backlog.
>
> **Drift check (run first)**: `git diff --stat 1b545c9a..HEAD -- src/config/features-table.ts`

## Status

- **Priority**: P2
- **Effort**: M (audit itself: done. The backlog it produces: L.)
- **Category**: tests / direction
- **Audited at**: commit `f1f8c39d`, 2026-10-28
- **Issue**: [LAC-4772](/LAC/issues/LAC-4772), filed from
  [LAC-3813](/LAC/issues/LAC-3813), which came from
  [LAC-3803](/LAC/issues/LAC-3803)

## Why this matters

The board settled the question on 2026-10-17: shipkit exists so that every
bones feature is already installed and each one can be tested properly. That
makes weight the wrong lens. LAC-3803 measured how much a downstream could
delete. Nobody had measured whether an installed feature can actually be
exercised, which is the thing the premium product is selling.

"Installed" and "exercisable" turn out to be different claims, and the gap
between them is where four dead flags and one live defect were hiding.

## Method

Reproducible, so the table can be regenerated when the feature set moves.

1. **Feature set**: the 51 keys in `src/config/features-table.ts`, read through
   `FEATURE_KEYS` rather than by eye. That file is the single declaration point;
   `features-config.ts`, `src/env.ts` and `scripts/doctor.ts` all derive from it.
2. **Exercise surface** (column A): grep for the feature's flag name
   (`<KEY>_ENABLED`), its `env` keys, and its `enable`/`disable` switch across
   `src/app/`, then hand-walk each hit. The grep alone **underestimates**: a
   route can exercise a feature through a server action without ever naming the
   flag (`/upload` reaches S3 that way), so every `none` in column A was
   confirmed by tracing the feature's implementation modules outward to their
   importers. Two files are excluded as surfaces because they report status
   rather than exercise anything: `(kit)/_components/feature-grid.tsx` and
   `next-steps-section.tsx`.
3. **Test coverage** (column B): two passes. First the same flag grep over
   `tests/`. Then, because a behavior test usually names the module and not the
   flag, a second pass mapping each feature's implementation modules to the test
   files that import them. `tests/unit/config/features-table.test.ts` is
   excluded from both: it asserts the list of flag names, so counting it would
   mark all 51 features covered and measure nothing.
4. **Independence** (column C): `requires` and `anyOf` from the table, plus
   whatever the exercise surface itself needs. `/upload` is gated on
   `FILE_UPLOAD`, but it also calls `auth()` and writes through `userService`,
   so exercising S3 needs auth and a database that the table never mentions.

### Column vocabulary

**A, exercise surface**

| Value   | Meaning                                                                      |
| ------- | ---------------------------------------------------------------------------- |
| `demo`  | A route under `(demo)` whose purpose is this feature.                        |
| `app`   | Reachable in a normal flow: sign-in card, checkout, admin, settings, API.    |
| `mount` | Injected globally by a provider or layout. Nothing to visit, nothing to see. |
| `none`  | No code path reaches it.                                                     |

**B, test coverage**

| Value       | Meaning                                                                  |
| ----------- | ------------------------------------------------------------------------ |
| `behavior`  | A test runs the feature's own code.                                      |
| `structure` | A test asserts a source-level property without running the feature.      |
| `guard`     | Only proves the disabled-refusal fires, not that the enabled path works. |
| `none`      | Nothing beyond the flag-name list.                                       |

## Findings

51 features.

Surface: 28 `app`, 11 `mount`, 6 `none`, 4 umbrellas with no surface of their
own, 2 `demo` (both of them `/upload`, the single route covering `S3` and
`FILE_UPLOAD`).

Coverage: 14 `behavior`, 6 `behavior` that only prove the provider list is
assembled from the flag, 1 `behavior` against a mock, 1 `structure`, 7 `guard`,
22 `none`.

| #   | Feature                  | A: surface | Where                                                              | B: test              | C: independent?                                                  |
| --- | ------------------------ | ---------- | ------------------------------------------------------------------ | -------------------- | ---------------------------------------------------------------- |
| 1   | `DATABASE`               | app        | dashboard, `/projects`, every service                              | behavior             | root dependency                                                  |
| 2   | `PAYLOAD`                | app        | `/cms`, `[...slug]` catch-all                                      | behavior             | needs `DATABASE`                                                 |
| 3   | `BUILDER`                | app        | `(integrations)/builder.io/[...slug]`                              | structure            | standalone, needs an external space with content                 |
| 4   | `MDX`                    | app        | `/blog`, `/docs`                                                   | none                 | standalone. Flag gates nothing (see gap 3)                       |
| 5   | `PWA`                    | app        | `/serwist/[path]`, `manifest.ts`                                   | behavior             | standalone                                                       |
| 6   | `EVLOG`                  | none       | logging backend, no surface                                        | behavior             | standalone                                                       |
| 7   | `DEVTOOLS`               | mount      | `(app)/layout.tsx`, dev only                                       | none                 | standalone                                                       |
| 8   | `DEVTOOLS_FONT_SELECTOR` | mount      | `(app)/layout.tsx`                                                 | none                 | needs `DEVTOOLS`                                                 |
| 9   | `DEVTOOLS_REACT_GRAB`    | mount      | `react-grab-config.ts`                                             | none                 | needs `DEVTOOLS` + one AI key                                    |
| 10  | `LIGHT_MODE`             | app        | `/settings/appearance`, theme switcher                             | none                 | standalone                                                       |
| 11  | `DARK_MODE`              | app        | `/settings/appearance`, theme switcher                             | none                 | standalone                                                       |
| 12  | `HAPTICS`                | mount      | `kit-provider.tsx`                                                 | none                 | standalone                                                       |
| 13  | `BETTER_AUTH`            | app        | `api/better-auth/[...path]`                                        | behavior             | needs `DATABASE`. Contributes no sign-in control                 |
| 14  | `AUTH_CLERK`             | app        | `src/proxy.ts` middleware, `/sign-in` forward                      | behavior             | standalone, needs a Clerk project                                |
| 15  | `AUTH_STACK`             | none       | nothing                                                            | none                 | standalone. **No implementation at all** (gap 1)                 |
| 16  | `AUTH_CREDENTIALS`       | app        | sign-in card, password form                                        | behavior             | needs `PAYLOAD` -> `DATABASE` ([LAC-3822](/LAC/issues/LAC-3822)) |
| 17  | `AUTH_RESEND`            | app        | sign-in card, magic link form                                      | behavior             | needs `RESEND` + a verified sender                               |
| 18  | `AUTH_BITBUCKET`         | app        | sign-in card OAuth button                                          | behavior (list only) | standalone, needs a real OAuth app                               |
| 19  | `AUTH_DISCORD`           | app        | sign-in card OAuth button                                          | behavior (list only) | standalone, needs a real OAuth app                               |
| 20  | `AUTH_GITHUB`            | app        | sign-in card OAuth button                                          | behavior (list only) | standalone, needs a real OAuth app                               |
| 21  | `AUTH_GITLAB`            | app        | sign-in card OAuth button                                          | behavior (list only) | standalone, needs a real OAuth app                               |
| 22  | `AUTH_GOOGLE`            | app        | sign-in card OAuth button                                          | behavior (list only) | standalone, needs a real OAuth app                               |
| 23  | `AUTH_TWITTER`           | app        | sign-in card OAuth button                                          | behavior (list only) | standalone, needs a real OAuth app                               |
| 24  | `AUTH_VERCEL`            | app        | `/connect/vercel/auth`, `/settings/account`                        | guard                | standalone, needs a Vercel integration                           |
| 25  | `AUTH_GUEST`             | app        | sign-in card guest form                                            | behavior             | **standalone, zero external config** (see gap 5)                 |
| 26  | `SUPABASE_AUTH`          | none       | `src/lib/supabase/*` imported by nothing                           | none                 | standalone. **Orphaned** (gap 1)                                 |
| 27  | `AUTH_JS`                | umbrella   | derived from 9 provider flags                                      | none                 | derived                                                          |
| 28  | `AUTH`                   | umbrella   | derived from 6 strategies                                          | behavior             | derived                                                          |
| 29  | `AUTH_METHODS`           | umbrella   | derived from 12 methods                                            | behavior             | derived. `auth-ui-availability` exists because this flag lies    |
| 30  | `RESEND`                 | app        | contact form, waitlist, feedback mail                              | behavior             | standalone                                                       |
| 31  | `GITHUB_API`             | app        | `/admin/github`, `install/api/github/*`                            | behavior             | standalone, needs a token                                        |
| 32  | `GOOGLE_SERVICE_ACCOUNT` | app        | `(integrations)/google-docs`                                       | none                 | standalone, needs a service account                              |
| 33  | `OPENAI`                 | app        | `/api/docs/search`                                                 | none                 | standalone                                                       |
| 34  | `ANTHROPIC`              | none       | key-presence badge only                                            | none                 | standalone. **Gates nothing** (gap 1)                            |
| 35  | `LEMONSQUEEZY`           | app        | checkout, `webhooks/lemonsqueezy`                                  | behavior             | standalone, needs a store                                        |
| 36  | `POLAR`                  | app        | `(integrations)/polar`, `webhooks/polar`                           | guard                | standalone, needs an org                                         |
| 37  | `STRIPE`                 | app        | `(integrations)/stripe/checkout`, `webhooks/stripe`                | guard                | standalone, needs keys                                           |
| 38  | `S3`                     | demo       | `/upload`                                                          | guard                | surface needs `AUTH` + `DATABASE` (gap 4)                        |
| 39  | `VERCEL_BLOB`            | none       | Payload storage adapter only                                       | guard                | needs `PAYLOAD` in practice (gap 2)                              |
| 40  | `REDIS`                  | app        | rate limits on `api/github/*`, `api/docs/search`, magic-link guard | behavior (mocked)    | standalone                                                       |
| 41  | `VERCEL_INTEGRATION`     | app        | `/settings/account`, `/connect/vercel`                             | guard                | standalone                                                       |
| 42  | `POSTHOG`                | mount      | `analytics-provider.tsx`                                           | none                 | standalone. Verify only in PostHog's own dashboard               |
| 43  | `UMAMI`                  | mount      | `analytics-provider.tsx`                                           | none                 | standalone. Same                                                 |
| 44  | `DATAFAST`               | mount      | `analytics-provider.tsx`                                           | none                 | standalone. Same                                                 |
| 45  | `STATSIG`                | mount      | `analytics-provider.tsx`                                           | none                 | standalone. Same                                                 |
| 46  | `GOOGLE_ANALYTICS`       | mount      | `analytics-provider.tsx`                                           | none                 | standalone. Same                                                 |
| 47  | `GOOGLE_TAG_MANAGER`     | mount      | `analytics-provider.tsx`                                           | none                 | standalone. Same                                                 |
| 48  | `C15T`                   | mount      | `consent-provider.tsx` via `kit-provider`                          | none                 | standalone, needs a consent.io URL                               |
| 49  | `CONSENT_MANAGER`        | umbrella   | derived from `C15T` or an enable flag                              | none                 | derived                                                          |
| 50  | `TURNSTILE`              | none       | component + lib, imported by nothing                               | none                 | standalone. **Orphaned, and no kill switch** (gap 1)             |
| 51  | `FILE_UPLOAD`            | demo       | `/upload`                                                          | guard                | umbrella over `S3`/`VERCEL_BLOB`, **and it is wrong** (gap 2)    |

### What the demo group actually covers

The seed in LAC-4772 said `(demo)` exercises trpc, upload, browser, network and
blog-authors. Walking them: `/upload` is the only one that exercises a feature
in the table (S3, through `uploadFileAction`). `/trpc` exercises tRPC and the
database, and **tRPC is not a feature in the table at all**. `/browser`,
`/network` and `/blog-authors` are component demos. The 14 routes under
`(demo)/examples/*` are the stock shadcn example screens.

So the honest count is **one demo route exercises anything in the table**, and
it covers two rows: `S3` and the `FILE_UPLOAD` umbrella over it. The demo group
is a component gallery that happens to contain one feature exerciser, which is
a different thing from what its name implies.

## Ranked gaps

Ranked by what a wrong answer costs a downstream, not by how many rows it touches.

### 1. Four flags gate nothing. A downstream can configure them and get silence. (P1)

`AUTH_STACK`, `SUPABASE_AUTH`, `ANTHROPIC` and `TURNSTILE` are declared,
documented, and reportable by `bun run doctor` as `on`. None of them changes
any behavior:

- **`AUTH_STACK`**: no `@stackframe/*` dependency in `package.json`, and the
  only reference to `STACK_PROJECT_ID` anywhere in `src/` is the table row that
  declares it. Setting all three keys makes `AUTH_ENABLED` and
  `AUTH_METHODS_ENABLED` go true and adds no way to sign in.
- **`SUPABASE_AUTH`**: `@supabase/supabase-js` is installed and
  `src/lib/supabase/{client,server,types}.ts` exist, but nothing imports them.
  Same umbrella effect as above.
- **`ANTHROPIC`**: no Anthropic SDK dependency. The key feeds a "Configured"
  badge in `integration-service.ts` and one `anyOf` branch of
  `DEVTOOLS_REACT_GRAB`.
- **`TURNSTILE`**: `src/components/turnstile.tsx` and `src/lib/turnstile.ts`
  are complete and imported by nothing. No form is protected. The table row
  already notes it has no kill switch, which is moot while it has no effect.

This is the worst class of gap because the flag is the product's promise.
`src/lib/auth/auth-ui-availability.ts` was written after townofharmony.org
shipped an empty sign-in card for exactly this reason, and its header comment
already names Stack and Supabase as contributing no control. The UI now fails
closed. The flags still lie.

Each one is a two-way decision: implement it or delete the row. Deleting is
cheaper and is the honest default for Stack and Anthropic.

### 2. `FILE_UPLOAD` passes its own guard and then fails. (P1, live defect)

`uploadFileAction` asserts `FILE_UPLOAD`, which is
`anyOf: ["S3", "VERCEL_BLOB"]`. It then calls `uploadFile`, which is S3 only:
`src/server/services/file.ts` imports `generatePresignedUrl` from
`services/s3.ts` and has no Blob branch. `VERCEL_BLOB` is wired only into
`payload.config.ts` as a Payload storage adapter.

Failure scenario: a downstream sets `VERCEL_BLOB_READ_WRITE_TOKEN` and no AWS
keys. `FILE_UPLOAD_ENABLED` is true, so the guard passes.
`initializeS3Client()` returns null because `S3_ENABLED` is falsy,
`generatePresignedUrl` throws "S3 storage is not enabled or configured", and
`uploadFile` rewrites it to "Error uploading file: <name>". The operator
configured storage correctly, the guard told them uploads were enabled, and the
user gets a generic failure with the real reason only in the server log.

The guard comment says it "refuses when there is no store to write to", which
is true of the umbrella and false of the code path behind it. Fix is either a
Blob branch in `services/file.ts` or narrowing the assert to `S3`. Needs a
regression test either way (Rule 27).

### 3. `DISABLE_MDX` is not enforced. (P2)

`MDX_ENABLED` has two consumers: a nav item in `nav-main.tsx` and a status
string in `integration-service.ts`. `/blog` and `/docs` never check it. Setting
`DISABLE_MDX=true` hides a menu entry and flips a badge while every MDX route
keeps serving. A kill switch that does not kill is worse than no kill switch,
because an operator reaching for it believes they turned something off.

Same shape as gap 1, smaller blast radius. Either gate the content routes or
drop the `disable` key from the row.

### 4. The one feature demo cannot be run without three other features. (P2)

`/upload` is the only feature exerciser in `(demo)`, and exercising it needs a
signed-in session (`auth()` throws `Unauthorized`) plus a database
(`userService.addUserFile`) plus S3 credentials. None of `AUTH` or `DATABASE`
appears in `FILE_UPLOAD`'s `requires`, so the table claims an independence the
route does not have.

This is the general form of the LAC-3822 credentials-needs-Payload coupling,
and it is the thing that makes "each feature can be tested properly" false in
practice: the cheapest feature to verify still needs the three most expensive
ones configured first.

### 5. 22 of 51 features have no test beyond the flag-name list. (P2)

Grouped by why, because the fix differs:

- **Seven analytics and consent mounts** (`POSTHOG`, `UMAMI`, `DATAFAST`,
  `STATSIG`, `GOOGLE_ANALYTICS`, `GOOGLE_TAG_MANAGER`, `C15T`): there is
  nothing to assert in-process except that the right script tag renders under
  the right flag. That is a cheap, real test and none of them has it.
- **Six devtools, theme and haptics rows** (`DEVTOOLS`,
  `DEVTOOLS_FONT_SELECTOR`, `DEVTOOLS_REACT_GRAB`, `LIGHT_MODE`, `DARK_MODE`,
  `HAPTICS`): same shape. `theme.tsx` already branches on both mode flags at
  two call sites with no test pinning either.
- **Six OAuth providers**: `auth-providers.test.ts` and
  `session-strategy.test.ts` prove the provider list is assembled from the
  flags, which is the testable half, so they also sit outside the 22. The round
  trip needs a real provider and belongs in the e2e tier, where
  `auth-admin-flows.spec.ts` already sits disabled by owner decision.
- **Seven `guard`-only rows** (`STRIPE`, `POLAR`, `S3`, `VERCEL_BLOB`,
  `VERCEL_INTEGRATION`, `AUTH_VERCEL`, `FILE_UPLOAD`): also outside the 22,
  because `feature-disabled-refusals*.test.ts` proves the off path.
  Nothing proves the on path. Gap 2 is exactly what that asymmetry hides.
- **`BUILDER`**: `cms-catch-all-lazy-builder.test.ts` reads the page source and
  asserts no module-scope SDK import. Valuable, and not a behavior test.

The 22 are the first two groups plus `MDX`, `GOOGLE_SERVICE_ACCOUNT`, `OPENAI`,
`AUTH_JS`, `CONSENT_MANAGER` and the four dead flags from gap 1.

`AUTH_GUEST` is the lever here. It is the only sign-in method that needs no
external account, no key and no email: `authorize()` takes a name. Anything
that needs a session in order to be exercised, which is most of the dashboard,
`/upload`, payments and settings, can get one from guest. Turning guest on in
the test and e2e environments converts a large share of this list from
"needs an account somewhere" to "runnable locally". That is one decision, not
27 test files.

## Recommendation: should `doctor` report coverage?

**No. Add a lint-style check instead.**

`bun run doctor` answers "can this deployment run the feature", from the
environment it is pointed at. Coverage answers "does this repository exercise
the feature", which is a property of the source tree and identical on every
machine. Those are different questions with different lifetimes, and merging
them makes the operator-facing report carry a column no operator can act on.
A downstream running `doctor` on their own fork would see our coverage numbers
and read them as theirs.

The repo already has the right pattern for the source-tree question, twice:

- `tests/unit/server/actions/feature-disabled-refusals-coverage.test.ts`
  (LAC-5095) is an inventory test. One case per guarded export, so "the guard is
  applied" is a measured claim about all 11 files rather than a sampled one.
  Its own header records that a 5-of-11 sample let a real bug through.
- `bun run lint:ratchet` fails when a warning count grows past
  `biome-baseline.json`. Counts may drop freely, never rise.

Combine them. A new node test asserts, for every key in `FEATURE_KEYS`, that
the feature appears in a committed exercisability baseline, and that its
surface and coverage values have not regressed. Adding a table row with no
surface and no test fails the test, and the author either adds one or edits the
baseline deliberately in the same PR. That makes this document's table
self-maintaining rather than true only on 2026-10-28, and it puts the cost on
whoever adds the row.

What `doctor` should take from this audit is smaller and worth doing: it
currently reports `on`, `waiting` or `off` per feature, and gap 1 means `on`
can be true for a feature that does nothing. Four rows deserve to be gone or
implemented before `doctor` grows anything at all.

## Follow-ups

Filed from this audit, ranked as above:

- Gap 1, four flags that gate nothing: decide implement-or-delete per row.
- Gap 2, `FILE_UPLOAD` guard and backend mismatch, with a regression test.

Gaps 3 to 5 stay here as the backlog this audit exists to produce. Gap 5 should
not be filed as 27 issues; the `AUTH_GUEST`-in-test-env decision comes first
because it changes the cost of most of the rest.
