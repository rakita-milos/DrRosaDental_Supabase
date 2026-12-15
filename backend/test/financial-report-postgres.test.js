const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { assertSafeTestDatabase } = require('../../tests/playwright/utils/test-database-safety');
const { buildFinancialReport } = require('../services/financial-report-service');

test('financial reports use a consistent PostgreSQL snapshot and protected HTTP contracts', {
  skip: !process.env.SESSION_TEST_DATABASE_URL, timeout: 60000
}, async t => {
  const databaseUrl = process.env.SESSION_TEST_DATABASE_URL;
  assertSafeTestDatabase({ databaseUrl, env: { NODE_ENV: 'test', PLAYWRIGHT_ALLOW_DATABASE_MUTATION: '1' } });
  Object.assign(process.env, {
    NODE_ENV: 'test', DATABASE_URL: databaseUrl, PGSSL: 'false', PG_POOL_MAX: '1',
    JWT_SECRET: 'financial-test-only-secret-at-least-32-characters', DOCUMENT_STORAGE_DRIVER: 'local',
    CORS_ORIGIN: 'http://localhost:3010', API_URL: 'http://localhost:3010', TRUST_PROXY: 'loopback'
  });
  const { createPool } = require('../db/postgres');
  const { createDirectorReportsRepository } = require('../db/director-reports');
  const bcrypt = require('bcryptjs');
  const pool = createPool();
  const stamp = crypto.randomUUID().replaceAll('-', '');
  const currency = 'TST' + [...crypto.randomBytes(7)].map(byte => String.fromCharCode(65 + byte % 26)).join('');
  const missingCurrency = currency.replace(/^TST/, 'ZZZ');
  const userIds = [], patientIds = [], visitIds = [];
  let doctorId, currencyId, backend, server;
  t.after(async () => {
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    await pool.query('DELETE FROM visit_records WHERE id=ANY($1::int[])', [visitIds]);
    await pool.query('DELETE FROM patients WHERE id=ANY($1::int[])', [patientIds]);
    if (doctorId) await pool.query('DELETE FROM doctors WHERE id=$1', [doctorId]);
    if (currencyId) await pool.query('DELETE FROM codebook_items WHERE id=$1', [currencyId]);
    await pool.query('DELETE FROM audit_log WHERE user_id=ANY($1::int[])', [userIds]);
    await pool.query('DELETE FROM users WHERE id=ANY($1::int[])', [userIds]);
    await pool.end(); backend?.closePostgresPool();
  });
  const password = 'Financial-local-test-2026!';
  const emails = {};
  for (const role of ['director', 'staff']) {
    const email = `financial-${role}-${stamp}@example.com`; emails[role] = email;
    userIds.push((await pool.query('INSERT INTO users(email,password_hash,name,role) VALUES($1,$2,$3,$4) RETURNING id', [email, await bcrypt.hash(password, 4), 'Financial fixture', role])).rows[0].id);
  }
  doctorId = (await pool.query("INSERT INTO doctors(name) VALUES('ZZ Financial fixture') RETURNING id")).rows[0].id;
  currencyId = (await pool.query("INSERT INTO codebook_items(type,value,label,metadata) VALUES('currency',$1,$1,$2) RETURNING id", [currency, JSON.stringify({ exchangeRate: 200, rateBase: currency, rateCurrency: 'RSD' })])).rows[0].id;
  for (let i = 0; i < 2; i++) patientIds.push((await pool.query("INSERT INTO patients(first_name,last_name) VALUES('Financial',$1) RETURNING id", [stamp])).rows[0].id);
  const procedure = `Financial ${stamp}`;
  async function fixture(patientId, code, paid, debt, parts = [], procedureName = procedure) {
    const visitId = (await pool.query("INSERT INTO visit_records(patient_id,doctor_id,visit_date,procedure,status) VALUES($1,$2,'2026-10-15',$3,'Zavrseno') RETURNING id", [patientId, doctorId, procedureName])).rows[0].id;
    visitIds.push(visitId);
    const paymentId = (await pool.query("INSERT INTO payments(visit_record_id,patient_id,amount,amount_paid,currency,payment_status) VALUES($1,$2,$3,$4,$5,'legacy label') RETURNING id", [visitId, patientId, debt, paid, code])).rows[0].id;
    for (const part of parts) await pool.query('INSERT INTO payment_parts(payment_id,visit_record_id,patient_id,amount,currency,amount_rsd,exchange_rate_to_rsd) VALUES($1,$2,$3,$4,$5,$6,$7)', [paymentId, visitId, patientId, ...part]);
    return visitId;
  }
  await fixture(patientIds[0], 'RSD', 400, 600, [[400, 'RSD', 400, 1]]);
  await fixture(patientIds[0], currency, 20, 80, [[20, currency, 2000, 100], [2000, 'RSD', 2000, 1]]);
  await fixture(patientIds[1], 'RSD', 500, 0, [], `${procedure} legacy`);
  backend = require('../server'); await backend.ensureRuntimeReady();
  server = await new Promise(resolve => { const instance = backend.app.listen(0, '127.0.0.1', () => resolve(instance)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const tokens = {};
  for (const role of ['director', 'staff']) {
    const response = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: emails[role], password }) });
    assert.equal(response.status, 200); tokens[role] = (await response.json()).token;
  }
  async function get(type, role = 'director') {
    const response = await fetch(`${base}/api/director/reports/${type}`, { headers: role ? { Authorization: `Bearer ${tokens[role]}` } : {}, signal: AbortSignal.timeout(15000) });
    return { status: response.status, data: await response.json() };
  }
  await t.test('snapshot does not multiply balances or visits when payment parts are split', async () => {
    let queries = 0;
    const repo = createDirectorReportsRepository({ pgPool: { query(...args) { queries++; return pool.query(...args); } } });
    const snapshot = await repo.financialReport();
    assert.equal(queries, 1);
    const records = snapshot.records.filter(row => patientIds.includes(row.patient_id));
    assert.equal(records.length, 3);
    const report = buildFinancialReport({ ...snapshot, records });
    assert.equal(report.totalRevenue, 4900);
    assert.equal(report.totalDebt, 16600);
    assert.equal(report.totalAmount, 21500);
    assert.equal(report.paymentPercentage, '22.8');
    assert.equal(report.patients.length, 2);
  });
  await t.test('HTTP retains existing summary fields and returns exact native balances', async () => {
    const { status, data } = await get('financial'); assert.equal(status, 200);
    const row = data.patients.find(patient => patient.patientId === patientIds[0]);
    assert.deepEqual(row.amount, { RSD: 1000, [currency]: 100 });
    assert.deepEqual(row.paid, { RSD: 400, [currency]: 20 });
    assert.deepEqual(row.debt, { RSD: 600, [currency]: 80 });
    assert.equal(row.priceRsd, 21000);
    assert.equal(row.paidRsd, 4400);
    assert.equal(row.visits, 2);
    assert.equal(data.revenueByCurrency[currency], 20);
    assert.equal(data.debtByCurrency[currency], 80);
    assert.equal(typeof data.totalRevenue, 'number');
    assert.equal(typeof data.totalDebt, 'number');
    assert.equal(typeof data.paymentPercentage, 'string');
    assert.equal(typeof data.details.revenue, 'string');
    assert.ok(data.patients.some(patient => patient.patientId === patientIds[1]));
  });
  await t.test('procedure average includes paid work and converts full prices to RSD', async () => {
    const { status, data } = await get('procedures'); assert.equal(status, 200);
    assert.equal(data.find(row => row.procedure === procedure).avgCost, 10500);
    assert.equal(data.find(row => row.procedure === procedure).count, 2);
    assert.equal(data.find(row => row.procedure === `${procedure} legacy`).avgCost, 500);
  });
  await t.test('staff and anonymous requests cannot access financial data', async () => {
    assert.equal((await get('financial', 'staff')).status, 403);
    assert.equal((await get('financial', null)).status, 401);
    assert.equal((await get('summary', 'staff')).status, 403);
    assert.equal((await get('summary', null)).status, 401);
  });
  await t.test('summary counts distinct open balances and ignores paid records with stale labels', async () => {
    const repo = createDirectorReportsRepository({ pgPool: pool });
    await pool.query("UPDATE payments SET payment_status='Dugovanje' WHERE patient_id=$1", [patientIds[1]]);
    const { data, status } = await get('summary');
    assert.equal(status, 200);
    assert.match(data.asOf, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(data.totalDebtByCurrency[currency], 80);
    const report = (await get('financial')).data;
    assert.equal(data.debtorCount, report.patients.filter(p => Object.values(p.debt).some(n => n > 0)).length);
    const listed = await fetch(base + '/api/patient-summaries?payment=debtors', {
      headers: { Authorization: 'Bearer ' + tokens.director }
    });
    assert.equal(listed.status, 200);
    const ids = (await listed.json()).map(row => Number(row.patientId));
    assert.equal(ids.length, data.debtorCount);
    assert.ok(ids.includes(patientIds[0]));
    assert.ok(!ids.includes(patientIds[1]));
    const historic = await repo.financialSummary('2026-10-15');
    assert.equal(historic.monthlyRevenueByCurrency[currency], 20);
    assert.deepEqual(historic.totalDebtByCurrency, data.totalDebtByCurrency);
  });
  await t.test('collections use the receipt month and shift, service value uses the visit month', async () => {
    const id = await fixture(patientIds[0], 'RSD', 10000, 0, [[4000,'RSD',4000,1],[50,'EUR',6000,120]]);
    await pool.query("UPDATE visit_records SET visit_date='2081-01-31' WHERE id=$1", [id]);
    await pool.query(`UPDATE payment_parts SET use_actual_payment_date=true,
      payment_date=CASE WHEN currency='RSD' THEN DATE '2081-01-31' ELSE DATE '2081-02-02' END,
      receipt_shift=CASE WHEN currency='RSD' THEN 'Prva smena' ELSE 'Druga smena' END WHERE visit_record_id=$1`, [id]);
    const {status,data} = await get('monthly?year=2081');
    assert.equal(status,200);
    const { compareDirectorCollections } = require('../scripts/compare-director-collections');
    const comparison = await compareDirectorCollections(pool,'2081-02');
    const februaryReceipt = comparison.find(row => row.visit_id === id && row.currency === 'EUR');
    assert.equal(Number(februaryReceipt.till_difference),50);
    assert.ok(februaryReceipt.reasons.includes('datum uplate se razlikuje od posete'));
    const [jan,feb] = data.months;
    assert.deepEqual([jan.work, jan.received, jan.debt, feb.work, feb.received, feb.debt], [10000,4000,0,0,6000,0]);
    assert.deepEqual(feb.receipts[0], {date:'2081-02-02',shift:'Druga smena',currency:'EUR',legacy:false,amount:50,rsd:6000});
    const repo = createDirectorReportsRepository({ pgPool: pool });
    const before = await repo.financialSummary('2081-02-01');
    const after = await repo.financialSummary('2081-02-02');
    assert.deepEqual(before.monthlyRevenueByCurrency, {});
    assert.deepEqual(after.monthlyRevenueByCurrency, { EUR: feb.receipts[0].amount });
    assert.deepEqual((await repo.financialSummary('2081-01-31')).monthlyRevenueByCurrency, { RSD: jan.received });
    assert.equal(after.totalDebtByCurrency[currency], 80);
    assert.equal(before.debtorCount, after.debtorCount);
    const headers = { Authorization: 'Bearer '+tokens.director };
    const cash = await (await fetch(base+'/api/director/daily-cash-report?date=2081-02-02&shift=Druga%20smena',{ headers })).json();
    assert.equal(cash.totals.totalReceived.EUR, 50);
    await pool.query('DELETE FROM daily_cash_reports WHERE id=$1', [cash.id]);
  });
  await t.test('first report year includes historical visits, dated receipts and manual outflows', async () => {
    const reportYear = async () => {
      const { status, data } = await get('monthly?year=2026');
      assert.equal(status, 200);
      return data.firstYear;
    };
    const previous = await reportYear();
    const id = await fixture(patientIds[0], 'RSD', 100, 0, [[100, 'RSD', 100, 1]]);
    await pool.query("UPDATE visit_records SET visit_date='1902-05-04' WHERE id=$1", [id]);
    await pool.query("UPDATE payment_parts SET payment_date='1900-05-04' WHERE visit_record_id=$1", [id]);
    assert.equal(await reportYear(), Math.min(previous, 1902));
    await pool.query("UPDATE payment_parts SET payment_date='1901-05-04', use_actual_payment_date=true WHERE visit_record_id=$1", [id]);
    assert.equal(await reportYear(), Math.min(previous, 1901));
    const cash = await pool.query("INSERT INTO daily_cash_reports(report_date,shift) VALUES('1900-05-04',$1) RETURNING id", [stamp]);
    const cashId = cash.rows[0].id;
    try {
      await pool.query(`INSERT INTO daily_cash_report_lines(report_id,item_value,item_label,line_type,currency,amount)
        VALUES($1,'test','Test','outflow','RSD',100)`, [cashId]);
      assert.equal(await reportYear(), Math.min(previous, 1900));
    } finally {
      await pool.query('DELETE FROM daily_cash_reports WHERE id=$1', [cashId]);
      await pool.query('DELETE FROM visit_records WHERE id=$1', [id]);
    }
  });
  await t.test('December to January switches only receipts, with date fallback for old payments', async () => {
    const old = await fixture(patientIds[0], currency, 7, 3);
    const split = await fixture(patientIds[0], currency, 12, 0, [[5,currency,1000,200],[7,currency,1400,200]]);
    await pool.query("UPDATE visit_records SET visit_date='2082-12-31' WHERE id=ANY($1::int[])", [[old, split]]);
    await pool.query(`UPDATE payment_parts SET payment_date='2083-01-01', use_actual_payment_date=(amount=7)
      WHERE visit_record_id=$1`, [split]);
    const repo = createDirectorReportsRepository({ pgPool: pool });
    const dec = await repo.financialSummary('2082-12-31');
    const jan = await repo.financialSummary('2083-01-01');
    assert.equal(dec.monthlyRevenueByCurrency[currency], 12);
    assert.equal(jan.monthlyRevenueByCurrency[currency], 7);
    assert.equal(jan.totalDebtByCurrency[currency], 83);
    assert.equal(jan.debtorCount, dec.debtorCount);
  });
  await t.test('paying off an old visit raises monthly receipts and clears the last open balance', async () => {
    const id = await fixture(patientIds[1], 'RSD', 0, 1250);
    await pool.query("UPDATE visit_records SET visit_date='2020-01-10' WHERE id=$1", [id]);
    const before = (await get('summary')).data;
    const payment = await fetch(base + '/api/records/' + id + '/payment-parts', {
      method: 'POST', headers: { Authorization: 'Bearer ' + tokens.director, 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: 1250, currency: 'RSD', paymentDate: before.asOf })
    });
    assert.equal(payment.status, 201);
    const after = (await get('summary')).data;
    assert.equal(after.monthlyRevenueByCurrency.RSD, (before.monthlyRevenueByCurrency.RSD || 0) + 1250);
    assert.equal(after.totalDebtByCurrency.RSD, before.totalDebtByCurrency.RSD - 1250);
    assert.equal(after.debtorCount, before.debtorCount - 1);
  });
  await t.test('cash saves check identity and revision and preserve deactivated expense lines', async t => {
    const headers = { Authorization: 'Bearer '+tokens.director, 'Content-Type':'application/json' };
    const url = base+'/api/director/daily-cash-report';
    const date = '2081-03-12', shift = stamp;
    const read = async () => (await fetch(url+'?date='+date+'&shift='+shift,{headers})).json();
    const save = (report,lines,overrides={}) => fetch(url,{method:'PUT',headers,body:JSON.stringify({
      reportId:report.id, revision:report.revision, date, shift, lines, ...overrides
    })});
    const opened = await read();
    const item = (await pool.query("INSERT INTO codebook_items(type,value,label,metadata) VALUES('cash_report_item',$1,$1,$2) RETURNING id",
      [stamp,'{"lineType":"outflow"}'])).rows[0];
    t.after(async () => {
      await pool.query('DELETE FROM daily_cash_reports WHERE id=$1',[opened.id]);
      await pool.query('DELETE FROM codebook_items WHERE id=$1',[item.id]);
    });
    const lines = [{itemValue:stamp,amounts:{RSD:123},notes:{RSD:'historical'}}];
    assert.equal((await save(opened,lines,{date:'2081-03-13'})).status,409);
    const results = await Promise.all([save(opened,lines),save(opened,lines)]);
    assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
    await pool.query("UPDATE codebook_items SET is_active=false,label='Renamed' WHERE id=$1",[item.id]);
    const current = await read();
    assert.equal(current.manualLines.find(line=>line.itemValue===stamp).itemLabel,stamp);
    const saved = await (await save(current,[])).json();
    assert.equal(saved.totals.manualOutflow.RSD,123);
    assert.equal(saved.manualLines.find(line=>line.itemValue===stamp).notes.RSD,'historical');
  });
  await t.test('complete legal export covers more than 5000 rows once and retains password control', async () => {
    const marker = 'export-'+stamp;
    await pool.query("INSERT INTO patients(first_name,last_name) SELECT $1,n::text FROM generate_series(1,5001)n",[marker]);
    try {
      const uri = base+'/api/director/legal-export';
      const headers = { Authorization: 'Bearer '+tokens.director, 'X-DrRosa-Director-Password': password };
      assert.equal((await fetch(uri,{headers:{...headers,Authorization:'Bearer '+tokens.staff}})).status,403);
      const response = await fetch(uri,{headers});
      assert.equal(response.status,200);
      const body = await response.json();
      assert.equal(body.meta.complete,true);
      assert.deepEqual(body.meta.exported,body.meta.counts);
      const exported = body.patients.filter(p=>p.first_name===marker);
      assert.equal(exported.length,5001);
      assert.equal(new Set(exported.map(p=>p.id)).size,5001);
    } finally { await pool.query('DELETE FROM patients WHERE first_name=$1',[marker]); }
  });
  await t.test('missing rate returns a controlled error and succeeds after the bad fixture is removed', async () => {
    const badId = await fixture(patientIds[0], missingCurrency, 0, 1);
    try {
      for (const type of ['financial', 'procedures']) {
        const result = await get(type);
        assert.equal(result.status, 409);
        assert.equal(result.data.code, 'REPORT_RATE_MISSING');
      }
    } finally { await pool.query('DELETE FROM visit_records WHERE id=$1', [badId]); }
    assert.equal((await get('financial')).status, 200);
  });
});
