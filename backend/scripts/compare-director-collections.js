const { createPool } = require('../db/postgres');
const { reportReceiptsSql } = require('../db/report-receipts');

// Compare the old PAZARI shift columns and the original daily till with receipts,
// using one snapshot of the currently retained data. No patient details are returned.
async function compareDirectorCollections(pool, month) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error('Očekivan je period GGGG-MM.');
  const { rows } = await pool.query(`
    WITH receipts AS (${reportReceiptsSql}), bounds AS (
      SELECT $1::date AS start_date, $1::date + interval '1 month' AS end_date
    ), treatment_values AS (
      SELECT t.visit_record_id,
        sum(greatest(0,t.price - COALESCE(t.discount,0))) AS inferred_total,
        sum(greatest(0,t.price - CASE WHEN t.discount_type='percent'
          THEN t.price * least(100,COALESCE(t.discount_value,t.discount,0))/100
          ELSE COALESCE(t.discount_value,t.discount,0) END))
          FILTER (WHERE t.tooth_number IS DISTINCT FROM '__general__') AS tooth_total
      FROM treatments t JOIN visit_records vr ON vr.id=t.visit_record_id CROSS JOIN bounds b
      WHERE vr.visit_date >= b.start_date AND vr.visit_date < b.end_date GROUP BY t.visit_record_id
    ), prior AS (
      SELECT vr.id AS visit_id, vr.visit_date AS day, CASE WHEN p.currency='EUR' THEN 'EUR' ELSE 'RSD' END AS currency,
        CASE WHEN COALESCE(p.amount,0)>0 THEN 0 ELSE COALESCE(t.tooth_total,
          NULLIF(p.amount_paid,0),t.inferred_total,0) END AS old_pazari, 0 AS old_till, 0 AS received
      FROM visit_records vr LEFT JOIN payments p ON p.visit_record_id=vr.id
      LEFT JOIN treatment_values t ON t.visit_record_id=vr.id CROSS JOIN bounds b
      WHERE vr.visit_date >= b.start_date AND vr.visit_date < b.end_date
      UNION ALL
      SELECT vr.id, vr.visit_date, pp.currency, 0, pp.amount, 0
      FROM payment_parts pp JOIN visit_records vr ON vr.id=pp.visit_record_id CROSS JOIN bounds b
      WHERE vr.visit_date >= b.start_date AND vr.visit_date < b.end_date
    ), combined AS (
      SELECT * FROM prior UNION ALL
      SELECT visit_id, receipt_date, currency, 0, 0, amount FROM receipts CROSS JOIN bounds b
      WHERE receipt_date >= b.start_date AND receipt_date < b.end_date
    ), differences AS (
      SELECT visit_id, day, currency, SUM(old_pazari) AS old_pazari, SUM(old_till) AS old_till, SUM(received) AS received
      FROM combined GROUP BY visit_id,day,currency
      HAVING SUM(old_pazari) <> SUM(received) OR SUM(old_till) <> SUM(received)
    )
    SELECT d.visit_id, d.day::text, d.currency, d.old_pazari, d.old_till, d.received,
      d.received-d.old_pazari AS pazari_difference, d.received-d.old_till AS till_difference,
      array_remove(ARRAY[
        CASE WHEN p.amount > 0 AND p.amount_paid > 0 THEN 'delimična naplata' END,
        CASE WHEN EXISTS (SELECT 1 FROM receipts r WHERE r.visit_id=d.visit_id AND r.receipt_date<>r.visit_date) THEN 'datum uplate se razlikuje od posete' END,
        CASE WHEN EXISTS (SELECT 1 FROM receipts r WHERE r.visit_id=d.visit_id AND r.currency<>p.currency) THEN 'valuta uplate se razlikuje od valute posete' END,
        CASE WHEN p.currency NOT IN ('RSD','EUR') THEN 'stari PAZARI su prikazivali valutu kao RSD' END,
        CASE WHEN NOT EXISTS (SELECT 1 FROM payment_parts pp WHERE pp.visit_record_id=d.visit_id) THEN 'stari zapis bez stavki uplate' END,
        CASE WHEN d.old_pazari<>d.old_till THEN 'stari PAZARI su koristili vrednost posete ili dug' END
      ], NULL) AS reasons
    FROM differences d LEFT JOIN payments p ON p.visit_record_id=d.visit_id
    ORDER BY d.day,d.currency,d.visit_id`, [month+'-01']);
  return rows;
}

if (require.main === module) {
  const pool = createPool(); // An explicit DATABASE_URL selects the intended read-only source.
  compareDirectorCollections(pool, process.argv[2] || '')
    .then(rows => console.log(JSON.stringify(rows,null,2)))
    .catch(error => { console.error(error.message); process.exitCode = 1; })
    .finally(() => pool.end());
}

module.exports = { compareDirectorCollections };
