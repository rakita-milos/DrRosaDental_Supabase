// Date provenance and tender must agree between daily and monthly reports.
const reportReceiptsSql = `
  SELECT vr.id AS visit_id, vr.visit_date, CASE WHEN pp.use_actual_payment_date AND pp.payment_date IS NOT NULL
              THEN pp.payment_date ELSE vr.visit_date END AS receipt_date,
         pp.receipt_shift, NOT (pp.use_actual_payment_date AND pp.payment_date IS NOT NULL) AS visit_date_only,
         pp.amount, pp.currency, pp.amount_rsd, pp.exchange_rate_to_rsd,
         COALESCE(NULLIF(pp.payment_method, ''), 'Nepoznat način') AS payment_method
  FROM payment_parts pp JOIN visit_records vr ON vr.id = pp.visit_record_id
  UNION ALL
  SELECT vr.id, vr.visit_date, vr.visit_date, NULL, true, p.amount_paid, p.currency, NULL, NULL, 'Nepoznat način'
  FROM payments p JOIN visit_records vr ON vr.id = p.visit_record_id
  WHERE p.amount_paid > 0 AND NOT EXISTS (SELECT 1 FROM payment_parts pp WHERE pp.payment_id = p.id)
`;

module.exports = { reportReceiptsSql };
