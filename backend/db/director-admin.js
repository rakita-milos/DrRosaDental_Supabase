const { reportReceiptsSql } = require('./report-receipts');
const {
  execute,
  insertReturningId,
  queryMany,
  queryOne,
  withTransaction
} = require('./postgres');
function createDirectorAdminRepository({ pgPool }) {
  if (!pgPool) throw new Error('pgPool is required for postgres director admin repository.');
  return createPostgresDirectorAdminRepository(pgPool);
}

function createPostgresDirectorAdminRepository(pool) {
  return {
    procedureById(id) {
      return queryOne(pool, "SELECT * FROM codebook_items WHERE id = ? AND type = 'procedure' AND is_active = true", [id]);
    },

    procedureByName(name) {
      return queryOne(pool, `
        SELECT * FROM codebook_items
        WHERE type = 'procedure'
          AND is_active = true
          AND (lower(label) = lower(?) OR lower(value) = lower(?))
        ORDER BY sort_order, id
        LIMIT 1
      `, [name, name]);
    },

    activeActivityByValue(value) {
      return queryOne(pool, `
        SELECT * FROM codebook_items
        WHERE type = 'activity'
          AND is_active = true
          AND value = ?
        LIMIT 1
      `, [value]);
    },

    activeCurrencyMetadata(currency) {
      return queryOne(pool, "SELECT metadata FROM codebook_items WHERE type = 'currency' AND value = ? AND is_active = true LIMIT 1", [currency]);
    },

    listCodebooks({ type = null, activeOnly = false } = {}) {
      if (type) {
        return queryMany(pool, `
          SELECT * FROM codebook_items
          WHERE type = ? ${activeOnly ? 'AND is_active = true' : ''}
          ORDER BY sort_order, label
        `, [type]);
      }
      return queryMany(pool, `
        SELECT * FROM codebook_items
        WHERE (? = false OR is_active = true)
        ORDER BY type, sort_order, label
      `, [activeOnly]);
    },

    async createCodebookItem(item) {
      const id = await insertReturningId(pool, `
        INSERT INTO codebook_items (type, value, label, group_name, metadata, price, price_currency, is_active, sort_order)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, codebookParams(item, { postgres: true }));
      return this.findCodebookItem(id);
    },

    findCodebookItem(id) {
      return queryOne(pool, 'SELECT * FROM codebook_items WHERE id = ?', [id]);
    },

    async updateCodebookItem(id, item) {
      await execute(pool, `
        UPDATE codebook_items
        SET type = ?, value = ?, label = ?, group_name = ?, metadata = ?, price = ?, price_currency = ?, is_active = ?, sort_order = ?, updated_at = now()
        WHERE id = ?
      `, [...codebookParams(item, { postgres: true }), id]);
      return this.findCodebookItem(id);
    },

    async procedureUsage(value) {
      const row = await queryOne(pool, 'SELECT COUNT(*)::int as count FROM visit_records WHERE procedure = ?', [value]);
      return Number(row?.count || 0);
    },

    deleteCodebookItem(id) {
      return execute(pool, 'DELETE FROM codebook_items WHERE id = ?', [id]);
    },

    activeCurrencyValues() {
      return queryMany(pool, "SELECT value FROM codebook_items WHERE type = 'currency' AND is_active = true ORDER BY sort_order, label");
    },

    reportPaymentMethods() {
      return queryMany(pool, "SELECT value, metadata FROM codebook_items WHERE type = 'payment_method' ORDER BY is_active, id");
    },

    activeCashReportItems() {
      return queryMany(pool, `
        SELECT * FROM codebook_items
        WHERE type = 'cash_report_item' AND is_active = true
        ORDER BY sort_order, label
      `);
    },

    async ensureDailyCashReport({ reportDate, shift, userId }) {
      const lookup = 'SELECT *, report_date::text AS report_date FROM daily_cash_reports WHERE report_date = ? AND shift = ?';
      const existing = await queryOne(pool, lookup, [reportDate, shift]);
      if (existing) return existing;
      await execute(pool, `
        INSERT INTO daily_cash_reports (report_date, shift, created_by, updated_by)
        VALUES (?, ?, ?, ?) ON CONFLICT (report_date, shift) DO NOTHING
      `, [reportDate, shift, userId, userId]);
      return queryOne(pool, lookup, [reportDate, shift]);
    },

    dailyCashReportLines(reportId) {
      return queryMany(pool, 'SELECT * FROM daily_cash_report_lines WHERE report_id = ? ORDER BY item_label, currency', [reportId]);
    },

    dailyCashAutoRows({ reportDate, shift }) {
      return queryMany(pool, `
        WITH receipts AS (${reportReceiptsSql})
        SELECT * FROM receipts WHERE receipt_date = ?
        ${shift ? "AND COALESCE(receipt_shift, 'Smena nepoznata') = ?" : ''}
      `, shift ? [reportDate, shift] : [reportDate]);
    },

    dailyCashDebts({ reportDate, shift }) {
      return queryMany(pool, `
        SELECT
          p.first_name || ' ' || p.last_name AS patient,
          vr.procedure,
          vr.shift,
          pay.amount AS amount,
          pay.currency AS currency
        FROM payments pay
        JOIN visit_records vr ON vr.id = pay.visit_record_id
        JOIN patients p ON p.id = pay.patient_id
        WHERE vr.visit_date = ?
          ${shift ? 'AND vr.shift = ?' : ''}
          AND COALESCE(pay.amount, 0) > 0
        ORDER BY patient, vr.procedure
      `, shift ? [reportDate, shift] : [reportDate]);
    },

    saveDailyCashReport({ reportId, reportDate, shift, revision, lines, notes, userId }) {
      return withTransaction(pool, async (client) => {
        const updated = await execute(client, `
          UPDATE daily_cash_reports SET notes = COALESCE(?, notes), updated_by = ?, updated_at = now(), revision = revision + 1
          WHERE id = ? AND report_date = ? AND shift = ? AND revision = ? AND status <> 'locked'
        `, [notes, userId, reportId, reportDate, shift, revision]);
        if (!updated.changes) throw Object.assign(new Error('Kasa je promenjena ili zaključana. Ponovo učitajte izveštaj.'), { status: 409 });
        for (const line of lines) {
          await execute(client, `
            INSERT INTO daily_cash_report_lines (report_id, item_value, item_label, line_type, currency, amount, notes)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(report_id, item_value, currency) DO UPDATE SET
              amount = excluded.amount,
              notes = COALESCE(excluded.notes, daily_cash_report_lines.notes),
              updated_at = now()
          `, [reportId, line.itemValue, line.itemLabel, line.lineType, line.currency, line.amount, line.notes]);
        }
      });
    },

    doctors({ activeOnly = false } = {}) {
      return queryMany(pool, `
        SELECT id, name, specialization, license_number, email, phone, is_active,
               google_color_id, calendar_color, calendar_text_color, created_at
        FROM doctors
        WHERE (? = false OR is_active = true)
        ORDER BY name
      `, [activeOnly]);
    },

    findDoctor(id) {
      return queryOne(pool, 'SELECT * FROM doctors WHERE id = ?', [id]);
    },

    async createDoctor(doctor) {
      const id = await insertReturningId(pool, `
        INSERT INTO doctors (
          name, specialization, license_number, email, phone, is_active,
          google_color_id, calendar_color, calendar_text_color
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, doctorParams(doctor));
      return this.findDoctor(id);
    },

    async updateDoctor(id, doctor) {
      await execute(pool, `
        UPDATE doctors
        SET name = ?, specialization = ?, license_number = ?, email = ?, phone = ?, is_active = ?,
            google_color_id = ?, calendar_color = ?, calendar_text_color = ?
        WHERE id = ?
      `, [...doctorParams(doctor), id]);
      return this.findDoctor(id);
    },

    async deactivateDoctor(id) {
      await execute(pool, 'UPDATE doctors SET is_active = false WHERE id = ?', [id]);
      return this.findDoctor(id);
    },

    async doctorUsage(id) {
      const row = await queryOne(pool, `
        SELECT
          (SELECT COUNT(*)::int FROM visit_records WHERE doctor_id = ?) AS records,
          (SELECT COUNT(*)::int FROM appointments WHERE doctor_id = ?) AS appointments
      `, [id, id]);
      return {
        records: Number(row?.records || 0),
        appointments: Number(row?.appointments || 0)
      };
    }
  };
}

function doctorParams(doctor) {
  return [
    doctor.name,
    doctor.specialization,
    doctor.licenseNumber,
    doctor.email,
    doctor.phone,
    Boolean(doctor.isActive),
    doctor.googleColorId,
    doctor.calendarColor,
    doctor.calendarTextColor
  ];
}

function codebookParams(item, { postgres = false } = {}) {
  return [
    item.type,
    item.value,
    item.label,
    item.groupName,
    item.metadataJson,
    item.price,
    item.priceCurrency,
    postgres ? Boolean(item.isActive) : item.isActive,
    item.sortOrder
  ];
}

module.exports = {
  createDirectorAdminRepository
};
