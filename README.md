# Exegesis Backend

Shared Express/Prisma/PostgreSQL API for the Exegesis mobile and web applications.

## Documentation

- [Google redirect login: exact domain/callback values and backend checklist](docs/google-redirect-login.md).

- [Complete backend and integrations manual](docs/PLATFORM_GUIDE.md).
- [Support notification setup, delivery diagnostics and acceptance tests](docs/support-push.md).
- [R2 account migration and verification](docs/R2_ACCOUNT_MIGRATION.md).
- [Existing API reference](docs/API.md); verify endpoint details against current routers.
- [Cross-platform documentation and PDF export instructions](../PROJECT_DOCUMENTATION.md).

The platform manual covers Google/JWT authentication, Scripture catalogues,
user data, study resources, plans, Lab, journal/export, support/realtime,
Cloudflare R2, Firebase push, Stripe, email, translation and narration.

Support pushes require Firebase Admin credentials on the backend handling the
admin reply. Run `node scripts/check-push-config.js`, then authenticated
`POST /push/test` for the intended reader. Message persistence, live sockets,
Firebase acceptance and actual phone display are separate outcomes. A working
native Daily Verse alarm does not verify server push. Keep Admin keys in ignored
local configuration or deployment secrets, never in Git or Docker images.

## Development

Configure a local ignored `.env` using `.env.example` and provision the database
and required content. Use Node.js 22 LTS (22.12 or later); Docker and CI use
Node 22 too. From this directory:

```bash
nvm install
nvm use
npm install
npm run dev
```

`npm run dev` first applies committed migrations with `prisma migrate deploy`,
then generates Prisma Client. Both development and production startup stop if
migrations fail, rather than running against an outdated schema. These commands
use the database in `DATABASE_URL`: use a local database for isolated development.
They never reset the database or seed/replace existing content.

For a low-latency development database and cache, run
`docker compose -f compose.dev.yml up -d --wait`, then start the backend:

```bash
DATABASE_URL=postgresql://exegesis:exegesis_dev@127.0.0.1:55433/exegesis \
REDIS_URL=redis://127.0.0.1:56379 REQUEST_TIMING=true npm run dev
```

Use the same local connection when importing reviewed fixtures or restoring a
sanitized development dump. Existing `.env` settings are left intact. Railway
deployments should use the private Postgres and Redis URLs in the same region
as the backend.

With `REQUEST_TIMING=true`, inspect `Server-Timing` on admin users and verse
explanation edit, save, and list requests. Logs report rolling p50/p95 samples
per route and cache outcome. The DB count is Prisma operations, not individual
SQL statements, and parallel dependency timings can overlap. Compare cold and
warm requests separately. In development, the browser Performance timeline and
mobile debug console also report the edit, save, and list round trips.

The editor's non-English language is warmed after saves. Set
`ADMIN_PREVIEW_WARM_LANGUAGES` to warm additional excerpt translations. The
compact list clients can show source excerpts when a provider is slow; a
source fallback is not cached as a completed localization. Each client
retries the visible page once in the background.

To backfill **titles only** for books already in the database (without creating
missing books or replacing authored titles/content), preview then apply:

```bash
npm run seed:book-prologue-titles -- --dry-run
npm run seed:book-prologue-titles -- --apply
npm run build:book-overview-packs -- --all
npm run verify:book-overview-packs
```

Backfilled headings combine the existing book name and key theme. The publisher
reuses exact-source pre-title translations and their translated themes; custom
titles are translated normally. Packs and checksums are written before the live
manifest is updated. Missing source books remain explicitly unavailable.

If Prisma reports that `book_prologues.title` does not exist, stop the server,
run `npm run db:deploy`, then restart `npm run dev`. Do not use `prisma migrate
reset` or mark the new title migration as applied without actually running it.

After switching Node versions, stop the old development server and run
`npm run dev` again. An already-running Node 20/nodemon process keeps its old
runtime even after a new terminal switches to Node 22. Production needs a
redeploy to rebuild the updated Docker image.

Tests: `npm test`. The production `npm start` script runs
`prisma migrate deploy` (never `prisma db push`) before starting the service.
Baseline the existing Railway database once with `npm run db:baseline` — see
[the platform manual](docs/PLATFORM_GUIDE.md#database-migrations).
