# Supabase schema deploy plan

Apply this plan to an isolated staging database before a production release.

## Scope

- Add Google Calendar import metadata to `appointments`.
- Add `google_calendar_sync_jobs` for one-running-sync locking and sync status history.
- Add `app_notifications` for multi-device sync notifications.
- Add appointment overlap protection for doctor and chair scheduling.
- Keep Google all-day/special events importable as non-blocking `google_event` rows.
- Keep recorded visit payment dates and their display. New payment rows show their recorded receipt date.
- Process the Google outbound queue with a renewable claim after a booking transaction commits. Calendar events use a generic title, time, optional color and a private appointment reference.

## Director reports

The director cash changes use `20261207122944_director_cash_receipt_shift.sql`. It adds a nullable receipt shift and a revision on each daily report. Existing receipts retain their date provenance and an unknown receipt shift. Deploy the migration before the updated backend and reload any open director cash forms. During rollback, pause cash edits until all writers support the same revision check.

On a staging copy, set `DATABASE_URL` explicitly and run `node backend/scripts/compare-director-collections.js YYYY-MM` for each month under review. The read-only output compares the former PAZARI shift columns and daily receipt totals with the revised collections by visit ID, date and currency. It uses the data still present in the copy. For historical manual expenses that were already removed, compare with a verified recovery copy.

## Billing migration identity

The hosted migration ledger uses `20261023124917_billing_request_integrity.sql`. Its DDL matches the former Git file `20261015223148_billing_request_integrity.sql`, with the addition of transaction timeouts. The local test migration runner recognizes the old filename. If a hosted environment still records the old version, compare its migration history and objects with the canonical file before reconciling its ledger. Apply only the migrations that are actually pending in that environment.

## Pre-deploy checks

Run these checks against the target Supabase database before applying the schema:

```sql
select current_schema();

select a1.id as appointment_id, a2.id as overlaps_with, a1.doctor_id, a1.chair_id, a1.starts_at, a1.ends_at
from appointments a1
join appointments a2
  on a1.id < a2.id
 and coalesce(a1.google_event_type, 'appointment') = 'appointment'
 and coalesce(a2.google_event_type, 'appointment') = 'appointment'
 and a1.status in ('scheduled', 'confirmed', 'arrived')
 and a2.status in ('scheduled', 'confirmed', 'arrived')
 and (a1.doctor_id = a2.doctor_id or a1.chair_id = a2.chair_id)
 and a1.starts_at < a2.ends_at
 and a1.ends_at > a2.starts_at
order by a1.starts_at desc
limit 100;

select count(*) as running_sync_jobs
from google_calendar_sync_jobs
where status = 'running';
```

If existing overlaps are returned, review them before enabling strict exclusion constraints. The runtime trigger can still protect new writes, but historical rows should be corrected or marked with a Google warning when they are legitimate imports.

## Deploy order

1. Capture a PostgreSQL backup and a separate private copy of Storage objects from the same recovery point. Record each referenced object's bucket, key and SHA-256. Use a write pause or another method that establishes a consistent cut.
2. Restore the database and files into isolated staging. Verify the object count, referenced keys, hashes, access controls and downloads through a synthetic patient account. Record when recovery started, when the app became usable and the newest recoverable data timestamp.
3. Apply the pending files in `supabase/migrations` to staging. Run the overlap query again and test the previous backend against this additive schema.
4. Run backend and browser suites on disposable local data. Use staging only for controlled smoke tests with synthetic fixtures.
5. After approval, apply the pending migrations to production during a low-traffic window. Verify the schema and promote the tested deployment.
6. Check `/api/ready` for HTTP 200 and the intended Git SHA. For a manual deployment set `APP_COMMIT_SHA` to the 40-character SHA of the reviewed build.
7. In staging with a dedicated test calendar, verify that retries do not duplicate events, a cancelled booking does not create an event, and a round trip preserves clinical notes and patient links. Check the Google sync notification from a second session.

The local document adapter stores an absolute path for existing uploads. When rehearsing with that adapter, mount the restored files at the original path. With Supabase Storage, preserve the private bucket name and object keys referenced by the restored metadata.

## Acceptance checks after staging deploy

Run these checks after applying the schema in staging:

```sql
-- Manual appointments: same doctor and same chair at the same time must be rejected.
-- Manual appointments: same time on chair 1 and chair 2 can exist when doctor/chair rules allow it.
select tgname
from pg_trigger
where tgrelid = 'appointments'::regclass
  and tgname = 'trg_prevent_appointment_overlap';

select indexname
from pg_indexes
where tablename in ('appointments', 'google_calendar_sync_jobs', 'app_notifications')
order by tablename, indexname;

select column_name
from information_schema.columns
where table_name = 'appointments'
  and column_name in ('google_event_type', 'google_sync_warning', 'google_sync_warning_code')
order by column_name;
```

Then verify from the application:

- Create two valid same-time appointments in different chairs if the clinic workflow requires it.
- Try to create a duplicate same-chair appointment and confirm the API returns `409`.
- Confirm an existing payment's stored date and displayed date remain unchanged. Post a new payment for an older visit and verify its receipt date and remaining debt. Save clinical notes from an earlier form over a concurrent payment and verify the payment remains.
- Import a Google all-day event and confirm it appears as `google_event`, not as a day blocker.
- Start Google sync from Calendar on a visible week and confirm the result is not `partial`.
- Open another signed-in session and confirm the sync notification appears.

## Production release gate

Do not deploy the schema to production until all of these are true:

- Staging schema checks pass.
- Existing overlap query has been reviewed.
- Backend code version includes range Google pull support.
- A fresh database and Storage backup are paired and the isolated restore was verified.
- The previous deployment was tested on the additive schema and its ID is recorded.

## Rollback

Pause visit/payment writes during rollback so the older app cannot replace newly recorded payments. Reassign the production alias to the verified previous deployment on the additive schema. Keep the overlap trigger, payment-date flags and Google queue state in place. Use the paired backup only if a data restore is needed, after reviewing writes made since its recovery point.

## Approval note

Do not run this against the live Supabase database without explicit owner approval, because it changes production appointment write behavior.
