const assert = require('node:assert');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { createPool } = require('../db/postgres');
const { createCalendarRepository } = require('../db/calendar');
const { assertSafeTestDatabase } = require('../../tests/playwright/utils/test-database-safety');

const serverSource = readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const calendarRepoSource = readFileSync(path.join(__dirname, '..', 'db', 'calendar.js'), 'utf8');
const appointmentServiceSource = readFileSync(path.join(__dirname, '..', 'services', 'appointment-service.js'), 'utf8');
const schemaSource = readFileSync(path.join(__dirname, '..', 'database.postgres.sql'), 'utf8');
const authHelperSource = readFileSync(path.join(__dirname, '..', '..', 'tests', 'playwright', 'utils', 'auth.js'), 'utf8');

test('Google sync has server-side throttling and does not accept cron secret in query string', () => {
  assert.match(serverSource, /const googleSyncLimiter = createRateLimiter/);
  assert.match(serverSource, /app\.post\('\/api\/calendar-sync\/pull-google', googleSyncLimiter, authenticateToken/);
  assert.match(serverSource, /app\.post\('\/api\/calendar-sync\/daily-google-pull', googleSyncLimiter/);
  assert.match(serverSource, /const provided = req\.headers\['x-cron-secret'\]/);
  assert.doesNotMatch(serverSource, /req\.query\.secret/);
});

test('Google sync job lock is backed by a partial unique index and stale lock cleanup', () => {
  assert.match(schemaSource, /idx_google_calendar_sync_jobs_one_running/);
  assert.match(schemaSource, /WHERE status = 'running'/);
  assert.match(calendarRepoSource, /Google sync lock expired before completion/);
  assert.match(calendarRepoSource, /error\?\.code === '23505'/);
});

test('Appointment overlap protection exists at API and database layers', () => {
  assert.match(schemaSource, /CREATE EXTENSION IF NOT EXISTS btree_gist/);
  assert.match(schemaSource, /appointments_doctor_no_overlap/);
  assert.match(schemaSource, /appointments_chair_no_overlap/);
  assert.match(schemaSource, /EXCLUDE USING gist/);
  assert.match(schemaSource, /CREATE OR REPLACE FUNCTION prevent_appointment_overlap/);
  assert.match(schemaSource, /pg_advisory_xact_lock\(21400, NEW\.doctor_id\)/);
  assert.match(schemaSource, /CONSTRAINT = 'appointments_runtime_no_overlap'/);
  assert.match(schemaSource, /NEW\.google_sync_warning_code IN \('doctor_conflict', 'chair_conflict', 'chair_reassigned'\)/);
  assert.match(schemaSource, /google_sync_warning_code IS NULL/);
  assert.match(appointmentServiceSource, /function isAppointmentOverlapConstraintError/);
  assert.match(appointmentServiceSource, /error\?\.code === '23P01'/);
  assert.match(serverSource, /return sendAppointmentConflictError\(res\)/);
});

test('Playwright password login mode fails closed instead of falling back to token auth', () => {
  assert.match(authHelperSource, /PLAYWRIGHT_USE_PASSWORD_LOGIN !== "1"/);
  assert.match(authHelperSource, /throw new Error\(`Login setup failed/);
  assert.match(authHelperSource, /authenticateWithSignedToken/);
});

test('migrated PostgreSQL serializes overlapping reservations and leases one Google job once', {
  skip: !process.env.SESSION_TEST_DATABASE_URL, timeout: 20000
}, async t => {
  const databaseUrl = process.env.SESSION_TEST_DATABASE_URL;
  assertSafeTestDatabase({ databaseUrl, env: { NODE_ENV: 'test', PLAYWRIGHT_ALLOW_DATABASE_MUTATION: '1' } });
  const pool = createPool(databaseUrl);
  const otherPool = createPool(databaseUrl);
  let patientId, doctorId, chairId, appointmentId;
  t.after(async () => {
    try {
      if (appointmentId) await pool.query('DELETE FROM appointments WHERE id=$1', [appointmentId]);
      if (patientId) await pool.query('DELETE FROM patients WHERE id=$1', [patientId]);
      if (doctorId) await pool.query('DELETE FROM doctors WHERE id=$1', [doctorId]);
      if (chairId) await pool.query('DELETE FROM chairs WHERE id=$1', [chairId]);
    } finally { await Promise.all([pool.end(), otherPool.end()]); }
  });
  patientId = (await pool.query("INSERT INTO patients(first_name,last_name) VALUES ('Synthetic','Calendar') RETURNING id")).rows[0].id;
  doctorId = (await pool.query("INSERT INTO doctors(name) VALUES ('Synthetic calendar doctor') RETURNING id")).rows[0].id;
  chairId = (await pool.query('INSERT INTO chairs(name) VALUES ($1) RETURNING id', [`Synthetic ${randomUUID()}`])).rows[0].id;
  const insert = `INSERT INTO appointments(patient_id,doctor_id,chair_id,procedure_name,starts_at,ends_at,duration_minutes)
    VALUES ($1,$2,$3,'Synthetic booking','2026-11-26T12:00:00Z','2026-11-26T12:30:00Z',30) RETURNING id`;
  const params = [patientId, doctorId, chairId];
  const first = await pool.connect();
  const second = await otherPool.connect();
  try {
    await first.query('BEGIN');
    await second.query('BEGIN');
    appointmentId = (await first.query(insert, params)).rows[0].id;
    const duplicate = assert.rejects(second.query(insert, params), { code: '23P01' });
    await first.query('COMMIT');
    await duplicate;
  } finally {
    await Promise.all([first.query('ROLLBACK'), second.query('ROLLBACK')]);
    first.release();
    second.release();
  }

  const job = (await pool.query(`INSERT INTO calendar_sync_queue(appointment_id,action)
    VALUES ($1,'create_google_event') RETURNING id`, [appointmentId])).rows[0];
  await pool.query("INSERT INTO calendar_sync_queue(appointment_id,action) VALUES ($1,'update_google_event')", [appointmentId]);
  const calendar = createCalendarRepository({ pgPool: pool });
  const otherCalendar = createCalendarRepository({ pgPool: otherPool });
  const tokens = [randomUUID(), randomUUID()];
  const claimed = await Promise.all([calendar.claimCalendarSync(tokens[0]), otherCalendar.claimCalendarSync(tokens[1])]);
  assert.equal(claimed.filter(Boolean).length, 1);
  assert.equal(claimed.find(Boolean).id, job.id);
  const originalLease = tokens[claimed.findIndex(Boolean)];
  await pool.query("UPDATE calendar_sync_queue SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [job.id]);
  const renewed = randomUUID();
  assert.equal((await otherCalendar.claimCalendarSync(renewed)).id, job.id);
  assert.equal(await calendar.finishCalendarSync({
    queueId: job.id, appointmentId, leaseToken: originalLease, skippedReason: 'Stale worker'
  }), false);
  await otherCalendar.markSyncFailed({ queueId: job.id, leaseToken: renewed, error: 'Synthetic timeout' });
  assert.equal(await calendar.claimCalendarSync(randomUUID()), null);
});
