# MATCH INTELLIGENCE AI — Phase 1 Database Foundation

This is an additive PostgreSQL foundation for the existing V3.0 application. It does **not** replace `server.js`, the frontend, the Highlightly integration, or any prediction logic.

## Included

- PostgreSQL connection pool (`src/database/pool.js`)
- Transactional, checksum-protected migration runner (`src/database/migrate.js`)
- Initial schema for providers, competitions, seasons, teams, provider ID mapping, fixtures, raw provider payloads, model versions, immutable predictions, prediction markets, outcomes, data-quality events, and provider request logs
- Append-only prediction repository
- `db:check` and `db:migrate` commands
- Database unit tests using Node's built-in test runner

## Safety rules

1. Keep the existing V3.0 `server.js` and `public/index.html` unchanged during this phase.
2. Do not place provider API keys in frontend code or in this package.
3. Do not edit an already-applied migration. Add a new numbered SQL migration instead.
4. Prediction input/output/evidence snapshots are historical records. Insert a new prediction for a new model run; do not rewrite old forecasts.
5. No bulk historical import is performed by these scripts.

## Install

Replace the repository `package.json` with the included `package.json` only after saving a backup of the current file. It preserves the existing `start` command and adds `pg` plus database scripts.

Then run:

```bash
npm install
```

## Configure PostgreSQL

Create a PostgreSQL database in the same hosting environment as the Render web service. Add its **internal** connection string as the Render environment variable `DATABASE_URL`.

Optional settings:

- `DATABASE_SSL=false` for private/internal connections when the host says SSL is not required.
- `DATABASE_SSL=true` only when the provider requires SSL.
- `DATABASE_SSL_REJECT_UNAUTHORIZED=true` keeps certificate verification enabled. Do not disable it unless the database host explicitly requires that workaround.

Do not paste the connection string into chat, GitHub, or frontend files.

## Verify and migrate

Run these from the project root after `DATABASE_URL` is configured:

```bash
npm run db:check
npm run db:migrate
npm run db:migrate
npm run test:db
```

The second migration run should report zero new migrations. This confirms the migration is idempotent. `db:migrate` uses a PostgreSQL advisory lock and records SHA-256 checksums to prevent concurrent or silently modified migrations.

## Phase 1 boundary

This package deliberately does not yet connect the live Express routes to PostgreSQL. That integration is a separate, controlled step after the database has been provisioned and migration checks pass. Until then, the live V3.0 service continues to use its existing in-memory cache and provider flow.
