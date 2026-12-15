const { reportReceiptsSql } = require('./report-receipts');
const { queryMany, queryOne, withTransaction } = require('./postgres');
const LEGAL_EXPORT_TABLES = new Set([
  'patients',
  'visit_records',
  'patient_documents',
  'invoices',
  'insurance_claims',
  'clinical_chart_entries',
  'tooth_state_events',
  'clinical_notes',
  'patient_consents'
]);

function createDirectorReportsRepository({ pgPool }) {
  if (!pgPool) throw new Error('pgPool is required for postgres director reports repository.');
  return createPostgresDirectorReportsRepository(pgPool);
}

function assertLegalTable(table) {
  if (!LEGAL_EXPORT_TABLES.has(table)) {
    throw new Error(`Illegal export table: ${table}`);
  }
}

// One statement gives balances, receipts and currency metadata from the same
// PostgreSQL snapshot. Aggregate parts before joining so split payments do not
// multiply visit counts or outstanding balances.
function readFinancialSnapshot(pool) {
  return queryOne(pool, `
    WITH receipt_parts AS (
      SELECT payment_id, jsonb_agg(jsonb_build_object(
        'amount', amount, 'currency', currency, 'amount_rsd', amount_rsd,
        'exchange_rate_to_rsd', exchange_rate_to_rsd
      ) ORDER BY payment_date, id) AS parts
      FROM payment_parts GROUP BY payment_id
    ), report_records AS (
      SELECT vr.id AS visit_id, p.id AS patient_id,
        p.first_name || ' ' || p.last_name AS patient_name, vr.procedure,
        COALESCE(pay.amount, 0) AS amount_due,
        COALESCE(pay.amount_paid, 0) AS amount_paid,
        COALESCE(pay.currency, 'RSD') AS currency,
        COALESCE(rp.parts, '[]'::jsonb) AS payment_parts
      FROM visit_records vr
      JOIN patients p ON p.id = vr.patient_id
      LEFT JOIN payments pay ON pay.visit_record_id = vr.id
      LEFT JOIN receipt_parts rp ON rp.payment_id = pay.id
    )
    SELECT (SELECT COUNT(*)::int FROM patients) AS total_patients,
      COALESCE((SELECT jsonb_agg(r ORDER BY visit_id) FROM report_records r), '[]'::jsonb) AS records,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('value', value, 'metadata', metadata) ORDER BY id)
        FROM codebook_items WHERE type = 'currency' AND is_active = true), '[]'::jsonb) AS currencies
  `);
}

function createPostgresDirectorReportsRepository(pool) {
  return {
    streamLegalExport(tables, limit, write) {
      return withTransaction(pool, async client => {
        await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const counts = {}, exported = {}, truncated = {};
        for (const [key, table] of Object.entries(tables)) {
          assertLegalTable(table);
          const columns = table === 'tooth_state_events' ? '*, effective_date::text AS effective_date' : '*';
          const count = Number((await queryOne(client, `SELECT count(*) AS n FROM ${table}`)).n);
          counts[key] = count;
          const expected = Math.min(limit ?? count, count);
          let lastId = null, sent = 0;
          await write(`,${JSON.stringify(key)}:[`);
          while (sent < expected) {
            const size = Math.min(100, expected - sent);
            const rows = await queryMany(client, `SELECT ${columns} FROM ${table}
              ${lastId === null ? '' : 'WHERE id > ?'} ORDER BY id LIMIT ?`,
              lastId === null ? [size] : [lastId, size]);
            if (rows.length !== size) throw new Error('Broj redova izvoza se razlikuje od očekivanog.');
            if (table === 'clinical_chart_entries') for (const row of rows) {
              if (typeof row.surfaces === 'string') row.surfaces = JSON.parse(row.surfaces);
              row.surfaces ??= [];
            }
            await write((sent ? ',' : '') + rows.map(row => JSON.stringify(row)).join(','));
            lastId = rows[rows.length - 1].id;
            sent += size;
          }
          await write(']');
          exported[key] = sent;
          truncated[key] = sent < count;
        }
        return { limit, counts, exported, truncated, complete: !Object.values(truncated).includes(true) };
      });
    },

    restoreTests(limit = 20) {
      return queryMany(pool, 'SELECT * FROM backup_restore_tests ORDER BY checked_at DESC, id DESC LIMIT ?', [limit]);
    },

    // One snapshot, with the date restriction applied only to receipts.
    financialSummary(asOf) {
      return queryOne(pool, `
        WITH bounds AS (SELECT ?::date AS today),
        receipts AS (${reportReceiptsSql}),
        collected AS (
          SELECT currency, sum(amount) AS total FROM receipts CROSS JOIN bounds
          WHERE receipt_date >= date_trunc('month', today::timestamp)::date
            AND receipt_date <= today AND amount > 0
          GROUP BY currency
        ), outstanding AS (
          SELECT v.patient_id, p.currency, p.amount
          FROM payments p JOIN visit_records v ON v.id = p.visit_record_id
          WHERE p.amount > 0
        ), balances AS (
          SELECT currency, sum(amount) AS total FROM outstanding GROUP BY currency
        )
        SELECT COALESCE((SELECT jsonb_object_agg(currency, total) FROM collected), '{}') AS "monthlyRevenueByCurrency",
               COALESCE((SELECT jsonb_object_agg(currency, total) FROM balances), '{}') AS "totalDebtByCurrency",
               (SELECT count(DISTINCT patient_id)::int FROM outstanding) AS "debtorCount"
      `, [asOf]);
    },

    financialReport() {
      return readFinancialSnapshot(pool);
    },

    monthlySnapshot(year) {
      return queryOne(pool, `
        WITH bounds AS (SELECT make_date(?::int,1,1) AS start_date, make_date(?::int+1,1,1) AS end_date),
        receipts AS (${reportReceiptsSql}), visits AS (
          SELECT vr.id, vr.visit_date, vr.procedure, COALESCE(p.currency,'RSD') AS currency,
                 COALESCE(p.amount,0) AS debt, COALESCE(p.amount_paid,0)+COALESCE(p.amount,0) AS price
          FROM visit_records vr CROSS JOIN bounds b LEFT JOIN payments p ON p.visit_record_id=vr.id
          WHERE vr.visit_date >= b.start_date AND vr.visit_date < b.end_date
        ), work AS (
          SELECT v.visit_date, COALESCE(t.treatment_type,v.procedure) AS procedure,
                 COALESCE(t.currency,v.currency) AS currency,
                 CASE WHEN t.id IS NULL THEN v.price ELSE GREATEST(0,t.price-COALESCE(t.discount,0)) END AS amount
          FROM visits v LEFT JOIN treatments t ON t.visit_record_id=v.id
        ), services AS (
          SELECT w.visit_date, w.procedure, COALESCE(NULLIF(c.group_name,''),'Neraspoređeno') AS activity,
                 w.currency, count(*)::int AS count, sum(w.amount) AS amount
          FROM work w LEFT JOIN LATERAL (
            SELECT group_name FROM codebook_items WHERE type='procedure'
              AND (value=w.procedure OR label=w.procedure) ORDER BY is_active DESC,id LIMIT 1
          ) c ON true GROUP BY w.visit_date,w.procedure,c.group_name,w.currency
        ), expenses AS (
          SELECT r.report_date AS date,l.item_label AS label,l.currency,sum(l.amount) AS amount
          FROM daily_cash_report_lines l JOIN daily_cash_reports r ON r.id=l.report_id CROSS JOIN bounds b
          WHERE r.report_date >= b.start_date AND r.report_date < b.end_date AND l.line_type='outflow' AND l.amount>0
          GROUP BY r.report_date,l.item_label,l.currency
        )
        SELECT (SELECT jsonb_agg(r) FROM receipts r,bounds b WHERE receipt_date >= b.start_date AND receipt_date < b.end_date) AS receipts,
               (SELECT jsonb_agg(v) FROM visits v) AS visits, (SELECT jsonb_agg(s ORDER BY s.visit_date,s.procedure) FROM services s) AS services,
               (SELECT jsonb_agg(e ORDER BY e.date,e.label) FROM expenses e) AS expenses,
               (SELECT jsonb_agg(jsonb_build_object('value',value,'metadata',metadata)) FROM codebook_items WHERE type='currency' AND is_active) AS currencies,
               EXTRACT(YEAR FROM LEAST(
                 (SELECT min(visit_date) FROM visit_records),
                 (SELECT min(payment_date) FROM payment_parts WHERE use_actual_payment_date AND amount > 0),
                 (SELECT min(r.report_date) FROM daily_cash_reports r JOIN daily_cash_report_lines l ON l.report_id = r.id
                  WHERE l.line_type = 'outflow' AND l.amount > 0)
               ))::int AS first_year
      `, [year,year]);
    },

    patientsReport() {
      return queryMany(pool, `
        WITH balances AS (
          SELECT p.patient_id, currency, sum(amount) AS due
          FROM payments p WHERE amount > 0 GROUP BY p.patient_id, currency
        ), visits AS (
          SELECT patient_id, count(*)::int AS visits, max(visit_date)::text AS last_visit
          FROM visit_records GROUP BY patient_id
        )
        SELECT p.id, p.first_name || ' ' || p.last_name AS patient, COALESCE(v.visits,0) AS visits, v.last_visit,
          COALESCE((SELECT jsonb_object_agg(currency,due) FROM balances b WHERE b.patient_id=p.id),'{}') AS debt
        FROM patients p LEFT JOIN visits v ON v.patient_id=p.id ORDER BY p.last_name,p.first_name,p.id
      `);
    },

    async doctorsReport() {
      const total = await queryOne(pool, 'SELECT COUNT(*)::int as count FROM visit_records');
      const rows = await queryMany(pool, `
        SELECT d.id, d.name, COUNT(vr.id)::int as visit_count, COUNT(DISTINCT vr.patient_id)::int as patient_count
        FROM doctors d
        LEFT JOIN visit_records vr ON d.id = vr.doctor_id
        GROUP BY d.id, d.name
        ORDER BY visit_count DESC
      `);
      return { totalVisits: Number(total?.count || 0), rows };
    },

    proceduresReport() {
      return readFinancialSnapshot(pool);
    },

    doctors({ activeOnly = true } = {}) {
      return queryMany(pool, `
        SELECT id, name, specialization, license_number, email, phone, is_active,
               google_color_id, calendar_color, calendar_text_color
        FROM doctors
        WHERE (? = false OR is_active = true)
        ORDER BY name
      `, [activeOnly]);
    }
  };
}

module.exports = {
  createDirectorReportsRepository
};
