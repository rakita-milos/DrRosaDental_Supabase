SET LOCAL lock_timeout = '10s';

ALTER TABLE app.calendar_sync_queue
  ADD COLUMN lease_token uuid,
  ADD COLUMN lease_until timestamptz;

CREATE INDEX idx_calendar_sync_queue_unfinished
  ON app.calendar_sync_queue (appointment_id, id)
  WHERE status IN ('pending', 'retry', 'processing');
