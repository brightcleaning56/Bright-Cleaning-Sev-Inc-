# Backup, key custody and recovery

Status on `stabilize-candidate` (not deployed). Production build `e586204d5612` still makes the older database-only backup. The bundle below is **not in production** until a release is approved.

## 1. What a backup contains (bundle, when BACKUP_KEY is set)

One file per run, `brightclean-YYYYMMDD-HHMMSS.bundle.enc`, made by `backupbundle.js`:

- a consistent snapshot of the database (SQLite online backup, then `PRAGMA integrity_check`);
- every uploaded file in the uploads folder (documents, receipts, crew photos, site media, lead files), with its size and SHA-256;
- a manifest: creation time, build, key fingerprint (`key_id`), row counts for every table, and every file reference found in the database (table, column, row, file name) with whether that file is in the bundle.

The whole payload is encrypted with AES-256-GCM using a key derived from `BACKUP_KEY`. A wrong key or any changed byte is refused. The plain database is never left on disk and never sent off-site.

Local copies: the 14 newest are kept on the server's disk. Off-site: the same file is uploaded to the Backblaze B2 bucket when the `BACKUP_*` settings are present.

**Without `BACKUP_KEY`:** only a plain database copy is made, as before. Uploads are not included, and the server log says so. This case should not exist in production.

**Size limit:** the bundle is built and restored in memory. The default limit is 1 GiB of data (`BUNDLE_MAX_BYTES`). Above it the backup fails and the owner receives an alert. Plan to archive old uploads before reaching it.

## 2. What is NOT in any backup

- Environment settings: `BACKUP_KEY`, `JWT_SECRET`, SMTP, Twilio, Backblaze key, and every other secret set in Render. They must be recorded separately (section 3).
- The application code (it lives in git).
- The Render service configuration and its persistent-disk layout.
- Mail and text messages held by outside providers.

## 3. BACKUP_KEY custody (owner actions)

The key decrypts every bundle. Losing it makes every off-site and local bundle unreadable, although the live system keeps working.

Required:

1. **Password manager:** store the key as a secret named `Bright Clean BACKUP_KEY`, with the Render service name and the date it was set. Use at least 32 random characters.
2. **Second copy, offline:** write the key on paper or on an encrypted USB stick kept somewhere other than the office where the server runs. Do not email it or put it in a shared document.
3. **Record the fingerprint:** on the owner's machine, set `BACKUP_KEY` for that shell only and run `node scripts/backup-key-check.js`. It prints `key_id` (a one-way fingerprint, not the key). Write the `key_id` and the date in section 6. Send only the `key_id` to whoever keeps the records.
4. **Never** put the key in chat, a ticket, a document, a commit, a log, or a screenshot. The scripts and tests in this repository never print it.

Rotation: set a new `BACKUP_KEY` in Render, record its `key_id` and date in section 6, and keep the **old** key for as long as any bundle made with it still exists (14 local copies, plus the B2 retention you set). Old bundles open with the old key only.

## 4. Off-site copy (Backblaze B2)

The B2 settings are `BACKUP_BUCKET`, `BACKUP_KEY_ID`, `BACKUP_KEY_SECRET`, `BACKUP_S3_ENDPOINT`. The key used there should be limited to the one bucket. Owner checks:

- all five variables exist on the live service (not their values);
- a recent `brightclean-*.bundle.enc` object appears in the bucket (after release) and its size is close to the local copy;
- the B2 bucket keeps old versions for the retention you choose, so a bad backup does not replace a good one;
- Settings > Backups shows the last off-site result as `ok`.

## 5. Recovery procedure

Follow `docs/RESTORE_RUNBOOK.md`. In short:

1. Copy the bundle from B2 (or the local folder) to a working machine.
2. `$env:BACKUP_KEY = "<key from the password manager>"` in that shell only.
3. `node scripts/restore-bundle.js <bundle> <new-empty-folder>`. It refuses a folder that is not empty, refuses the live folders, and prints a JSON report. The report must show `"passed": true`.
4. Start a copy of the server on the restored folders with a **new** `JWT_SECRET` and `DISABLE_SCHEDULER=1` (see the runbook). Check `/api/health` and a few records.
5. Only after a real incident: restore production following `PRODUCTION_RUNBOOK.md`, with an owner approval.

## 6. Evidence and records

| Item | Value |
|---|---|
| Key fingerprint (`key_id`) of the production BACKUP_KEY | **not yet recorded (owner action, step 3)** |
| Date the key was set in Render | **owner to record** |
| Date of the last production bundle restore drill with the owner's key | **none yet (owner action)** |

### Automated drill (synthetic data, isolated)

`tests/backup-dr-test.js` and `tests/backup-bundle-test.js` run in the chain. The drill starts a source server with a test key, uploads a PDF through the API, takes a bundle through the app's backup endpoint, restores it with the CLI into a new folder, starts a second server on the restored folders with a different JWT secret, and checks the customer record, the document record, the file bytes and a 401 for old sessions. It does not use production data, customer records or the live folder. Results are in `docs/QA_UPDATE_2026-12-24.md`.

## 7. Known limits and open items

- Production has not received the bundle format yet; until a release is approved, production backups still lack uploads.
- The bundle is built in memory (1 GiB default limit).
- No restore drill has been run against a **real production bundle** with the owner's key. That requires the owner to run section 5 with the production key. The drill record table in `RESTORE_RUNBOOK.md` stays blank until then.
- B2 object lock and lifecycle rules are not configured by this code; they must be set in the B2 console.
