# Gather

Gather is an original responsive social app with a JavaScript Next.js App Router frontend and a separate Express + Socket.IO backend. PostgreSQL and Prisma provide the persistent relational data layer. It includes credentials and Google authentication, profiles, public/private accounts, follows and follow requests, posts/carousels, likes/comments/bookmarks, search/hashtags, notifications, direct messages, stories, reels, and one-to-one voice/video calls routed through a mediasoup SFU.

## Requirements

- Node.js 20 or newer
- npm 10 or newer
- Docker Desktop with Compose (PostgreSQL 16 + MinIO), or compatible PostgreSQL/S3-compatible storage

## Local setup (PowerShell)

Run these commands from `repository root`.

```powershell
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
npm install
docker compose up -d postgres
npm run db:generate
npm run db:migrate
```

For local media, provision a private S3-compatible test bucket and set the `MINIO_*` connection values. To use the bundled AIStor service, obtain a valid license from the provider, set `MINIO_LICENSE_FILE` to its private local path (or place it at the ignored `minio.license` path), and run `docker compose up -d minio`. Compose refuses a missing license file. Do not publish the license. The database and object storage ports are bound to loopback.

Start the backend and frontend in separate terminals:

```powershell
npm run dev:backend
npm run dev:frontend
```

Open `http://localhost:3000`. Use `localhost` consistently for local development so the host-only Auth.js session cookie is available to the frontend/API topology used by this app.

For demo data, create a separate loopback PostgreSQL database named `gather_demo`, apply the schema to that target, then run `npm run db:seed` with its `DATABASE_URL` and `GATHER_SEED_DEMO=true`. Repeated runs preserve existing records. The demo loads public example media from third-party hosts. The seed creates fictional demo accounts `maya`, `noah`, `amara`, `leo`, and `sofia`, all using the local-only password `GatherDemo2026!`. Never deploy seed credentials to a public environment.

## Data architecture

- PostgreSQL stores users, profiles, follows/follow requests, blocks and mutes, posts/media metadata, likes, comments/replies, bookmarks, hashtags, reports, notifications, conversations/messages/read receipts and soft-delete markers, stories/views, reels, and call metadata.
- PostgreSQL stores media metadata and an `s3://bucket/object-key` reference. Actual image/video bytes live in S3-compatible object storage. Local development uses MinIO in Docker; production can use S3, Cloudflare R2, or another S3-compatible service plus a CDN.
- Prisma is the ORM/typed query layer between the JavaScript backend and PostgreSQL.
- Usernames are normalized and uniquely constrained. New credential accounts do not store an email address. Historical email values remain during the staged Google-account transition.

## Authentication

Auth.js owns the browser session. New credential accounts use a username and password; there is no email-based password recovery. Existing credential accounts retain their usernames, passwords, IDs, and content. Google sign-in maps Auth.js's verified provider account ID to a Gather user through a server-only account-sync request protected by `INTERNAL_AUTH_SECRET`. A matching email never automatically links accounts. Express and Socket.IO validate the exact Auth.js cookie using the server-only `AUTH_SECRET`. No bearer token or signing key is exposed to browser JavaScript.

Google sign-in requires `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `NEXT_PUBLIC_GOOGLE_LOGIN=true`, along with the existing `AUTH_SECRET`, `INTERNAL_AUTH_SECRET`, `AUTH_URL`/`NEXTAUTH_URL`, and backend origin settings. Register `http://localhost:3000/api/auth/callback/google` for local development. See the [auth transition guide](docs/deployment/auth-transition.md) before considering a production rollout: legacy Google-only accounts require a reviewed link to preserve their IDs and content.

Generate independent secrets with:

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

Put different values in `AUTH_SECRET` and `INTERNAL_AUTH_SECRET`.

For Google-only account deletion, set GOOGLE_DELETION_REDIRECT_URI on the backend and register that exact public callback with the existing Google OAuth client. Its path is /api/users/me/google-deletion/callback. Use HTTPS in production. Verify on staging that Google returns a recent signed auth_time after a fresh sign-in. The confirmation fails safely when Google supplies a stale or missing claim. An existing unmapped Google-only account needs individual ownership verification through an operator before adding a provider mapping. Email equality alone never establishes ownership.

## Privacy and safety

Gather supports public/private accounts, blocking, and muting. Blocking is enforced server-side and removes existing follow relationships in both directions. Blocked users cannot follow, message, call, or retrieve content across the blocked boundary. Mutes hide posts, reels, and stories from the muter's lists without changing follows. Profiles and Settings expose these controls. Accounts, posts, and comments can be reported privately. Configured administrators can review reports and moderation history in the admin area.

This is an application-level privacy system, not a substitute for deployment-level access controls, moderation, abuse handling, or legal/privacy policy.

## Voice and video calls

Socket.IO carries authenticated call control and mediasoup negotiation messages. Audio/video RTP stays on mediasoup WebRTC transports; it never passes through Socket.IO or PostgreSQL.

Local development defaults to `MEDIASOUP_LISTEN_IP=127.0.0.1`. For remote devices or deployment, configure an appropriate listen interface, `MEDIASOUP_ANNOUNCED_ADDRESS`, and open the configured UDP/TCP RTC range. The current app is intentionally single-backend-instance; multi-instance deployment requires shared call/presence coordination and a Socket.IO adapter.

The current SFU setup has no TURN credentials. Some restrictive NAT/firewall configurations may still need a TURN service.

## Useful commands

```powershell
npm run db:generate
npm run db:migrate
npm run db:migrate -- --name describe_change
npm test
npm run lint --workspace=backend
npm run lint --workspace=frontend
npm run lint
npm run build
npm run test:e2e
```

`GET http://localhost:4000/health` reports API, PostgreSQL, and MinIO health. Current development upload limits are 12 MB per image, 120 MB per video and 240 MB total per ordinary multipart upload. New media is uploaded into private MinIO storage and served to the browser through short-lived presigned URLs.

The backend periodically removes stories expired for more than an hour, stale temporary uploads, and read notifications older than 90 days. `CLEANUP_INTERVAL_MS` controls the interval in milliseconds and defaults to `1800000` (30 minutes); cleanup is disabled in the test environment.

Set `ADMIN_USER_IDS` to a comma-separated list of operator-verified immutable Gather user IDs to grant access to the report review and bulk media import pages; the default empty value grants no admin access. Verify the intended IDs in a private staging environment before replacing the old username configuration. The bulk importer uses the existing private S3-compatible storage settings and Python 3 standard library. It accepts ZIP archives up to 1 GB with up to 500 JPG/JPEG or MP4 files (5 GB expanded total); images are limited to 100 MB and videos to 500 MB. Job JSON and pending archives persist under `uploads/.bulk-imports` and are resumed after backend restarts. Keep this directory on persistent storage and include it in restricted backups. The `20261113000000_password_changed_and_report_review` migration adds password-session revocation and report review metadata; bulk imports do not require a database migration.

## Documentation

- [Development workflow](DEVELOPMENT.md)
- [Architecture](ARCHITECTURE.md)
- [API and Socket.IO contract](docs/API.md)
- [Follow-up work](TODO.md)
- [Security notes](SECURITY.md)
- [Media storage](STORAGE.md)
- [Authentication transition and Google OAuth](docs/deployment/auth-transition.md)

## Deployment notes

The Kubernetes manifests and root Dockerfiles are optional deployment examples. Review the target environment and security requirements before using them.

Reel recommendation feature snapshots refresh every `RECO_FEATURES_INTERVAL_MS` (default `600000` ms). Recommendation events and impressions are cleaned after `RECO_EVENT_RETENTION_DAYS` (default `180` days); set it to `0` to disable this cleanup.

Reels starts with creator-balanced discovery. The backend attempts the private `kuairand_zero_shot_v1` ranker after `REELS_QUALIFIED_INTERACTION_THRESHOLD` distinct Reels (default 50). A Reel qualifies when a retained impression records at least 3 seconds watched, or half its duration for videos shorter than 3 seconds, or when a retained like, save, share, or comment event exists. New accounts start with personalization off. Existing settings are preserved. Turning off personalization disables model ranking, new impression recording and inclusion in subsequent exports. Resetting recommendation history clears progress. Online events and impressions default to 180 days of retention through `RECO_EVENT_RETENTION_DAYS` (0 disables expiry). Reset does not delete prior offline copies. Keep exports restricted, assign a private 32-byte or longer `RECO_EXPORT_KEY`, and choose a `RECO_EXPORT_SCOPE` per intended dataset. Export v2 uses scope-specific pseudonyms and one versioned labels field. Treat it as pseudonymous behavioral data. Retire affected datasets and regenerate from the eligible source after erasure decisions.

The frozen KuaiRand service scores Gather's privacy-filtered candidates with Gather IDs treated as out of vocabulary. Its quality on Gather data has not been validated. `cold_start_v1` keeps discovery available when the ranker is disabled or cannot return compatible results. Configure `REELS_RECOMMENDER_URL`, `REELS_RECOMMENDER_TOKEN`, `REELS_RECOMMENDER_SCHEMA_FINGERPRINT`, and `REELS_RECOMMENDER_TIMEOUT_MS` in the backend environment. See `docs/GATHER_RECOMMENDER_INTEGRATION.md`.


