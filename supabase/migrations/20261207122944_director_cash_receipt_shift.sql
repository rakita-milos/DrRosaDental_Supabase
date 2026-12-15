SET LOCAL lock_timeout = '10s';

ALTER TABLE app.payment_parts ADD COLUMN receipt_shift text;
ALTER TABLE app.daily_cash_reports ADD COLUMN revision integer NOT NULL DEFAULT 0;
