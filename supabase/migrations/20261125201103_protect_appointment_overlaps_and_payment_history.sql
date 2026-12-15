SET LOCAL lock_timeout = '10s';

ALTER TABLE app.payments ADD COLUMN revision bigint NOT NULL DEFAULT 0;
ALTER TABLE app.payment_parts ADD COLUMN use_actual_payment_date boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION app.prevent_appointment_overlap()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path = app, pg_temp
AS $function$
BEGIN
  IF NEW.status NOT IN ('scheduled', 'confirmed', 'arrived')
    OR COALESCE(NEW.google_event_type, 'appointment') <> 'appointment' THEN
    RETURN NEW;
  END IF;

  IF NEW.google_event_id IS NOT NULL
    AND NEW.google_sync_warning_code IN ('doctor_conflict', 'chair_conflict', 'chair_reassigned') THEN
    RETURN NEW;
  END IF;

  IF NEW.starts_at >= NEW.ends_at THEN
    RAISE EXCEPTION 'Appointment end time must be after start time.'
      USING ERRCODE = '22007', CONSTRAINT = 'appointments_valid_time_range';
  END IF;

  PERFORM pg_advisory_xact_lock(21400, NEW.doctor_id);
  PERFORM pg_advisory_xact_lock(21401, NEW.chair_id);

  IF EXISTS (
    SELECT 1
    FROM appointments existing
    WHERE existing.id <> COALESCE(NEW.id, 0)
      AND COALESCE(existing.google_event_type, 'appointment') = 'appointment'
      AND existing.google_sync_warning_code IS NULL
      AND existing.status IN ('scheduled', 'confirmed', 'arrived')
      AND (existing.doctor_id = NEW.doctor_id OR existing.chair_id = NEW.chair_id)
      AND existing.starts_at < NEW.ends_at
      AND existing.ends_at > NEW.starts_at
    LIMIT 1
  ) THEN
    RAISE EXCEPTION 'Appointment overlaps with an existing appointment.'
      USING ERRCODE = '23P01', CONSTRAINT = 'appointments_runtime_no_overlap';
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_prevent_appointment_overlap ON app.appointments;
CREATE TRIGGER trg_prevent_appointment_overlap
  BEFORE INSERT OR UPDATE OF doctor_id, chair_id, starts_at, ends_at, status,
    google_event_id, google_event_type, google_sync_warning_code ON app.appointments
  FOR EACH ROW EXECUTE FUNCTION app.prevent_appointment_overlap();
