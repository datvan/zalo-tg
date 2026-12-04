# Plan: weekly self-cleanup of data (zalo-tg)

Status: implemented in code, not yet deployed or verified with real Telegram delivery (2026-12-04). The original design below is historical; the safety decisions in this section override it.

## Implemented scope and safety decisions

- `dataCleanup.ts`: plans candidates and executes only allowlisted temporary media older than 14 days. Browser caches, debug files and old backups are report-only. All durable job JSON, receipts, dedupe indices, mapping files and authentication state are preserved.
- Browser-cache deletion is **disabled**: process inspection is incomplete on this machine and a point-in-time process check cannot guarantee exclusive profile use. Do not enable it without an actual profile lease. Old profile deletion also remains manual.
- `dataCleanupService.ts`: Sunday 04:00 Asia/Ho_Chi_Minh, persisted weekly slots, first two completed scheduled runs are dry-run. `CLEANUP_ENABLED=1` permits later real temporary-media cleanup; `CLEANUP_FORCE_DRY_RUN=1` always prevents deletion.
- Exclusive cleanup lock prevents simultaneous cleaners. An uncertain stale lock requires manual recovery after confirming no cleaner is running; do not delete it automatically. Interrupted slots are skipped and the next scheduled run stays dry-run.
- `dataCleanupRuntime.ts`: checks video, durable pending/running and Telegram queues; skips cleanup while busy. Requires a single bridge instance. Browser discovery failure is reported, not interpreted as proof profiles are idle.
- Startup/shutdown wiring and configured `ADMIN_USER_IDS` summaries are implemented. Live delivery, deployment and default production configuration remain unverified.
- Manual command: `node scripts/cleanup-dry.mjs` (never deletes, sends messages or writes scheduler state).
- Verified locally: build; cleanup/queue tests 37 pass and 1 Windows symlink privilege skip; manual dry-run passes with zero eligible media at the time checked. These are not proof of live scheduler/Telegram operation.

## Why
On 2026-12-04 the folder was 3.3 GB. Measured causes:
- Chrome profiles in `data/` (fb, threads, tiktok): about 1.5 GB, mostly Cache, Code Cache, GPUCache, Service Worker, SODA language packs, component_crx_cache. All regenerate.
- Old profile `fb-profile-login-20261022-101757` (358 MB): logged out since 2026-11-17, not referenced by `.env`.
- `work/` backups and `tmp/*.mp4` from tests: about 270 MB.
- `data/social-video-queue/`: 3,919 job JSON files since August (15 MB, small but grows forever).
- Stale `data/debug_*`, `*.bak-*`, `*-ytdlp.log`.
Cookies and login state live in the profile files, not in the caches.

## Design
New module `src/utils/dataCleanup.ts` (one exported `runDataCleanup({ dryRun })`), called from the existing periodic scheduler in `src/index.ts`. No new dependency.

Schedule: Sunday 04:00 local time. On boot, run a catch-up if `data/cleanup-state.json` says the last run is older than 7 days. Skip (retry in 1 hour, max 3 times) when the social-video queue is running.

### Rules (each rule has path, age/size limit, dry-run output)
1. Browser profile caches: delete only these dir names inside the profiles named by `FB_PROFILE_DIR`, `TIKTOK_PROFILE_DIR` and `data/threads-profile`: `Cache`, `Code Cache`, `GPUCache`, `GrShaderCache`, `ShaderCache`, `DawnGraphiteCache`, `DawnWebGPUCache`, `Crashpad`, `component_crx_cache`, `SODA`, `SODALanguagePacks`, `OptGuideOnDeviceModel`, `optimization_guide_model_store`, `Service Worker/CacheStorage`, `Service Worker/ScriptCache`. Skip a profile if Chrome holds it (`SingletonLock` present, or a process has it as `--user-data-dir`).
2. Queue jobs: delete `status` done or skipped older than 30 days. Keep `failed` and anything not terminal. Before deleting, confirm dedupe still works: `social-video-repost-index.json` holds canonical keys, so verify with a test that a deleted job's URL is still rejected as duplicate.
3. Old profile dirs: `data/fb-profile-*`, `*-login-*`, `*-backup-*` that are not the active profile and are older than 14 days. Dry-run lists them; real deletion only after the first report was approved (see Decisions).
4. `work/` and `tmp/`: files and folders older than 14 days. `work/*.env.bak*` older than 30 days.
5. `data/debug_*`, `*.log`, `*.bak-*` older than 30 days.
6. Logs: rotate any `logs/*.log` over 20 MB (keep last 5 MB), delete rotated copies older than 30 days. PM2 logs in `~/.pm2/logs/zalo-tg-*` are outside the repo: leave to `pm2-logrotate`, document the command.
7. `message-map.json`, `sent-message-map.json`: not touched here (used by reply mapping). Add a size alert only (above 5 MB).

### Never touch
- Cookie and login files: `facebook-cookies.txt`, `fb-cookies.txt`, `Default/Cookies`, `Login Data`, `Local State`, `Preferences`.
- The profile named in `.env` as active (only its caches, rule 1).
- `.env`, `.git`, `node_modules`, `src`, `dist`.
- Any path outside the repo root. Resolve every path with `path.resolve` and reject if it does not start with the repo root (symlink check with `realpath`).

### Safety
- First 2 runs: `dryRun: true`. It only writes `data/cleanup-report.json` (what it would delete, bytes) and sends the Telegram admin chat one summary. Real deletion turns on with env `CLEANUP_ENABLED=1` after the user reads the report.
- A permission error (like the admin-created folder we hit on 2026-12-04) is logged and skipped; it never aborts the run and never retries with `takeown`.
- Hard cap per run: stop if it would delete more than 3 GB or more than 50,000 files, and alert instead.
- After a real run: send "freed X MB, skipped Y, errors Z". If `health.json` shows `fbSessionOk` false within 10 minutes after a run, send an alert naming the last cleanup.

## Slices (one Codex brief each, reviewed and tested in order)
1. `dataCleanup.ts` pure functions: rules table, `planCleanup()` returns a list (no deletion), with unit tests on a temp dir (script style like `scripts/unit-*.mjs`).
2. `executeCleanup()` with guards (root check, caps, lock check, permission errors) plus tests, including a symlink escape test and a cookie file that must survive.
3. Scheduler hook in `src/index.ts`, `cleanup-state.json`, Telegram summary, env flags. Add `npm run cleanup:dry` for manual use.
4. Dry-run on the real data, user reads the report, then enable.

## Done when
- `npm run cleanup:dry` lists candidates and deletes nothing.
- Unit tests prove: cookies survive, active profile survives, failed jobs survive, path outside root is refused, caps work.
- After one real run on the current data, `fbSessionOk` stays true and the queue worker still posts a test link.

## Decisions for the user
1. Day and time (default Sunday 04:00).
2. Retention: 30 days for done/skipped jobs, 14 days for work/tmp. OK?
3. Real deletion of old profile dirs (rule 3) without asking each time, or only list them?
4. Send the weekly summary to Telegram, yes or no.

## Known limits
- `data/fb-profile-login-20261022-101757` has folders owned by an elevated process; deletion needs an Administrator shell once. The job above skips such errors.
- The working tree has uncommitted changes from earlier work: commit or stash them before slice 1, so the diff of this feature stays readable.
