const { test, expect } = require("@playwright/test");
const { authenticate, credentialsFor } = require("../utils/auth");
const { cleanupRegressionData } = require("../utils/cleanup");
const { createPatientWithRecord, createPatient, createRecord, apiGet } = require("../utils/api");
const { expectDownloadedExcelContains, expectPdfReportContains } = require("../utils/exports");
const { AllRecordsPage } = require("../pages/AllRecordsPage");
const { DirectorPanelPage } = require("../pages/DirectorPanelPage");

const TEST_PREFIX = "EXPORTCHECK";

test('financial filters and totals match both exports, including same-name patients and empty results', async ({ page, request, baseURL }, testInfo) => {
  const stamp = Date.now();
  const firstName = TEST_PREFIX + stamp;
  const ids = [];
  const noVisits = await createPatient(request, baseURL, { firstName, lastName: 'BezPoseta',
    birthDate: '1991-06-10', phone: '0601112031', email: `${firstName}.none@example.com` });
  for (const [index, lastName, amount, paid] of [[0, 'Đorđević', 600, 400], [1, 'Đorđević', 0, 200], [2, 'Marić', 900, 0]]) {
    const patient = await createPatient(request, baseURL, { firstName, lastName, birthDate: `198${index}-01-01`,
      phone: '060222222' + index, email: `${firstName}.${index}@example.com` });
    ids.push(patient.id);
    await createRecord(request, baseURL, { patientId: patient.id, currency: 'RSD', amount, totalAmount: amount + paid,
      paymentParts: paid ? [{ amount: paid, currency: 'RSD' }] : [], note: firstName });
  }
  await authenticate(page, 'director');
  const panel = new DirectorPanelPage(page);
  await panel.goto();
  await panel.openReport('financial-report', '#payment-table');
  const rows = page.locator('#payment-table tr[data-patient-id]');
  await expect(rows.first()).toBeVisible();
  const count = await rows.count();
  const globalCards = page.locator('#financial-report .financial-summary');
  const original = await globalCards.innerText();
  const search = page.locator('#financial-search');
  const list = page.locator('#financial-options');
  const option = id => list.locator(`[data-patient-id="${id}"]`);
  const controls = page.locator('.financial-filters');
  const choose = async name => {
    await controls.locator('.custom-select-button').click();
    await controls.locator('.custom-select-list').getByRole('option', { name, exact: true }).click();
  };
  await page.locator('#financial-toggle').click();
  await expect(list).toBeVisible();
  await expect(list.locator('[data-patient-id]')).toHaveCount(count);
  await expect(option(noVisits.id)).toHaveCount(0);
  await expect(option(ids[0])).toContainText('Dug 600.00 RSD');
  await expect(option(ids[1])).toContainText('Plaćeno');
  await expect(option(ids[1])).toContainText('Karton #' + ids[1]);
  await option(ids[1]).click();
  await expect(rows).toHaveCount(1);
  await expect(rows).toHaveAttribute('data-patient-id', String(ids[1]));
  await expect(list).toBeHidden();
  const selected = await panel.exportCurrentReport('financial-report');
  for (const document of [await require('node:fs/promises').readFile(await selected.download.path(), 'utf8'),
    selected.pdf.text]) {
    expect(document).toContain(`(#${ids[1]})`);
    expect(document).not.toContain(`(#${ids[0]})`);
  }
  const pdfButton = page.locator('#financial-results .export-report-pdf');
  await expect(pdfButton).toBeFocused();
  await expect(search).toHaveValue(`${firstName} Đorđević (#${ids[1]})`);
  await choose('Da');
  await expect(rows).toHaveCount(0);
  await expect(search).toHaveValue(`${firstName} Đorđević (#${ids[1]})`);
  await expect(page.locator('#financial-results .export-report-excel')).toBeDisabled();
  await expect(page.locator('#financial-results .export-report-pdf')).toBeDisabled();
  await page.locator('#financial-clear').click();
  await expect(page.locator('#financial-debt')).toHaveValue('yes');
  await search.click();
  await expect(option(ids[1])).toHaveCount(0);
  await expect(option(ids[0])).toBeVisible();
  await search.press('Escape');
  await expect(list).toBeHidden();
  await choose('Svi');
  await search.fill('djordjevic ' + firstName.toLowerCase());
  await expect(rows).toHaveCount(2);
  await expect(list.getByRole('option')).toHaveCount(2);
  await search.press('ArrowDown');
  await search.press('ArrowDown');
  await search.press('ArrowUp');
  await search.press('Enter');
  await expect(rows).toHaveAttribute('data-patient-id', String(ids[0]));
  await search.fill('djordjevic ' + firstName.toLowerCase());
  await search.press('Tab');
  await expect(list).toBeHidden();
  await expect(page.locator('#financial-totals td')).toHaveText(['UKUPNO', '2', '1200.00 RSD', '600.00 RSD', '600.00 RSD', '50.0%']);
  await choose('Da');
  await expect(rows).toHaveCount(1);
  await expect(rows).toHaveAttribute('data-patient-id', String(ids[0]));
  await expect(page.locator('#financial-count')).toContainText(`1 od ${count}`);
  expect(await globalCards.innerText()).toBe(original);
  const { download, pdf } = await panel.exportCurrentReport('financial-report');
  const excel = await require('node:fs/promises').readFile(await download.path(), 'utf8');
  for (const document of [excel, pdf.text]) {
    for (const text of [`(#${ids[0]})`, 'Dugovanje — Da', 'Broj pacijenata — 1', 'UKUPNO', '40.0%', '600.00 RSD', 'djordjevic']) {
      expect(document).toContain(text);
    }
    expect(document).not.toContain(`(#${ids[1]})`);
    expect(document).not.toContain(`(#${ids[2]})`);
  }
  await choose('Ne');
  await expect(rows).toHaveCount(1);
  await expect(rows).toHaveAttribute('data-patient-id', String(ids[1]));
  await search.fill('#' + ids[0]);
  await expect(rows).toHaveCount(0);
  await expect(list).toContainText('Nema pacijenata');
  await search.press('Escape');
  await expect(page.locator('#financial-totals')).toBeEmpty();
  await expect(page.locator('#financial-results .export-report-excel')).toBeDisabled();
  await expect(page.locator('#financial-results .export-report-pdf')).toBeDisabled();
  await page.locator('#financial-reset').click();
  await expect(rows).toHaveCount(count);
  await expect(page.locator('#financial-results .export-report-excel')).toBeEnabled();
  await search.fill(String(ids[0]));
  await expect(rows).toHaveCount(1);
  await expect(rows).toHaveAttribute('data-patient-id', String(ids[0]));
  await search.press('Escape');
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(controls).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  expect(await page.locator('#financial-report .table-wrap').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await expect(rows.locator('[data-label="Dugovanje"]')).toHaveText('600.00 RSD');
  await page.locator('#financial-report').screenshot({ path: testInfo.outputPath('financial-mobile.png') });
});

test('financial patient dropdown works with a large list on desktop, tablet and phone', async ({ page }, testInfo) => {
  await authenticate(page, 'director');
  const longName = 'Željana Aleksandra Marija Katarina Sofija Ana Milica Isidora Tamara Valentina ' +
    'Mihajlović-Petrović-Vukosavljević-Karađorđević-Živković-Pavlović-Stojanović';
  const longChart = 2147483647;
  const patients = Array.from({ length: 1500 }, (_, i) => ({
    patientId: i + 1, patient: 'Pacijent ' + String(i + 1).padStart(4, '0'),
    visits: 1, amount: { RSD: 200 }, paid: { RSD: 100 }, debt: { RSD: 100 },
    percentage: '50.0', priceRsd: 200, paidRsd: 100
  })).reverse();
  patients[0] = { ...patients[0], patientId: longChart, patient: longName,
    debt: { RSD: 123456789.01, EUR: 12345678.90, USD: 9876543.21 } };
  let calls = 0;
  await page.route('**/api/director/reports/financial', route => {
    calls++;
    return route.fulfill({ json: { patients, revenueByCurrency: { RSD: 150000 },
      debtByCurrency: { RSD: 150000 }, paymentPercentage: '50.0' } });
  });
  const panel = new DirectorPanelPage(page);
  await panel.goto();
  await panel.openReport('financial-report', '#payment-table');
  const list = page.locator('#financial-options');
  const search = page.locator('#financial-search');
  const picker = page.locator('.financial-picker');
  const caption = page.locator('#financial-selected-caption');
  const longOption = list.locator(`[data-patient-id="${longChart}"]`);
  await expect(search).toBeEnabled();
  for (const width of [1920, 820, 375, 320]) {
    await page.setViewportSize({ width, height: 850 });
    await page.locator('#financial-toggle').click();
    await expect(list).toBeVisible();
    const options = list.locator('[data-patient-id]');
    await expect(options).toHaveCount(1500);
    await expect(options.first()).toContainText('Karton #1');
    expect(await list.evaluate(el => el.scrollHeight > el.clientHeight && el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    const fieldBox = await picker.boundingBox();
    const listBox = await list.boundingBox();
    if (width === 1920) {
      expect(fieldBox.width).toBeLessThanOrEqual(440);
      expect(listBox.width).toBeGreaterThan(fieldBox.width);
    }
    expect(listBox.x + listBox.width).toBeLessThanOrEqual(width);
    await search.fill('#' + longChart);
    await expect(longOption).toContainText(longName);
    await expect(longOption).toContainText('Karton #' + longChart);
    await expect(longOption.locator('.financial-amount')).toHaveText(['123456789.01 RSD', '12345678.90 EUR', '9876543.21 USD']);
    const detailsBox = await longOption.locator('.financial-patient-details').boundingBox();
    const debtBox = await longOption.locator('.financial-balance').boundingBox();
    if (width < 400) expect(debtBox.y).toBeGreaterThanOrEqual(detailsBox.y + detailsBox.height);
    else expect(debtBox.x).toBeGreaterThanOrEqual(detailsBox.x + detailsBox.width);
    expect(await list.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    expect(await longOption.evaluate(el => [...el.children].every(child => child.scrollWidth <= child.clientWidth + 1))).toBe(true);
    await longOption.click();
    const label = `${longName} (#${longChart})`;
    await expect(search).toHaveValue(label);
    await expect(caption).toBeVisible();
    await expect(caption).toHaveText(label);
    expect(await caption.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await expect(page.locator('#payment-table tr')).toHaveCount(1);
    if (width === 1920) await page.locator('#financial-report').screenshot({ path: testInfo.outputPath('financial-long-name.png') });
    await search.click();
    await list.getByRole('option', { name: 'Svi pacijenti' }).click();
    await expect(page.locator('#payment-table tr')).toHaveCount(1500);
  }
  expect(calls).toBe(1);
});

test('opening and applying financial filters keeps the page at the same scroll position', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 620 });
  await authenticate(page, 'director');
  const patients = Array.from({ length: 24 }, (_, index) => ({
    patientId: index + 1, patient: `Pacijent ${String(index + 1).padStart(2, '0')}`,
    visits: 1, amount: { RSD: 100 }, paid: {}, debt: { RSD: 100 },
    percentage: '0.0', priceRsd: 100, paidRsd: 0
  }));
  await page.route('**/api/director/reports/financial', route => route.fulfill({
    json: { patients, revenueByCurrency: {}, debtByCurrency: { RSD: 2400 }, paymentPercentage: '0.0' }
  }));
  const panel = new DirectorPanelPage(page);
  await panel.goto();
  await panel.openReport('financial-report', '#payment-table');
  const search = page.locator('#financial-search');
  const toggle = page.locator('#financial-toggle');
  const debt = page.locator('#financial-debt + .custom-select-button');
  const debtList = page.locator('#financial-debt ~ .custom-select-list');
  const patientList = page.locator('#financial-options');
  await expect(search).toBeEnabled();

  async function positionControl(control, top) {
    await control.evaluate((element, desiredTop) => window.scrollBy(0, element.getBoundingClientRect().top - desiredTop), top);
    return page.evaluate(() => window.scrollY);
  }

  async function expectPosition(scrollY) {
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(Math.abs(await page.evaluate(() => window.scrollY) - scrollY)).toBeLessThanOrEqual(1);
  }

  const atDebt = await positionControl(debt, 482);
  await debt.click();
  await expect(debtList).toBeVisible();
  await expectPosition(atDebt);
  expect(await debtList.evaluate(el => el.getBoundingClientRect().bottom <= innerHeight)).toBe(true);
  await debtList.getByRole('option', { name: 'Da', exact: true }).click();
  await expectPosition(atDebt);

  const atPatient = await positionControl(toggle, 495);
  await toggle.click();
  await expect(patientList).toBeVisible();
  await expectPosition(atPatient);
  expect(await patientList.evaluate(el => el.getBoundingClientRect().bottom <= innerHeight)).toBe(true);
  for (let i = 0; i < 12; i++) await search.press('ArrowDown');
  expect(await patientList.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  await expectPosition(atPatient);
  await search.press('Escape');

  const atTop = await positionControl(search, 20);
  await search.fill('#1');
  await expect(page.locator('#payment-table tr[data-patient-id]')).toHaveCount(1);
  await expectPosition(atTop);
  await search.press('Enter');
  await expect(search).toHaveValue('Pacijent 01 (#1)');
  await expectPosition(atTop);
  await debt.click();
  await debtList.getByRole('option', { name: 'Ne', exact: true }).click();
  await expect(page.locator('#payment-table tr[data-patient-id]')).toHaveCount(0);
  await expectPosition(atTop);

  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(page.locator('.financial-patient-section')).not.toHaveAttribute('style', /min-block-size/);
  await page.setViewportSize({ width: 375, height: 650 });
  await page.locator('#financial-reset').click();
  const mobilePatient = await positionControl(toggle, 515);
  await toggle.click();
  await expect(patientList).toBeVisible();
  await expectPosition(mobilePatient);
  await search.press('Escape');
  const mobileDebt = await positionControl(debt, 30);
  await debt.click();
  await debtList.getByRole('option', { name: 'Ne', exact: true }).click();
  await expect(page.locator('#payment-table tr[data-patient-id]')).toHaveCount(0);
  await expectPosition(mobileDebt);
});

test('financial report keeps partial payments, currencies and same-name patients distinct in UI and exports', async ({ page, request, baseURL }, testInfo) => {
  const stamp = Date.now();
  const firstName = `${TEST_PREFIX}${stamp}`;
  const one = await createPatient(request, baseURL, { firstName, lastName: 'SameName', birthDate: '1980-01-01', phone: '0601112233', email: `one.${stamp}@example.com` });
  const two = await createPatient(request, baseURL, { firstName, lastName: 'SameName', birthDate: '1990-01-01', phone: '0601112244', email: `two.${stamp}@example.com` });
  const procedure = `${TEST_PREFIX} procedure ${stamp}`;
  await createRecord(request, baseURL, { patientId: one.id, procedure, visitDate: '2020-03-01', currency: 'RSD', amount: 600, totalAmount: 1000, paymentParts: [{ amount: 400, currency: 'RSD', paymentDate: '2020-03-01' }], note: `${TEST_PREFIX} partial` });
  await createRecord(request, baseURL, { patientId: two.id, procedure, currency: 'EUR', amount: 60, totalAmount: 100, paymentParts: [{ amount: 40, currency: 'EUR', exchangeRateToRsd: 117 }], note: `${TEST_PREFIX} euro` });
  await authenticate(page, 'director');
  const panel = new DirectorPanelPage(page); await panel.goto();
  const report = await apiGet(request, baseURL, '/api/director/reports/financial', 'director');
  const revenueText = Object.entries(report.revenueByCurrency).filter(([, value]) => value > 0).map(([currency, value]) => `${value.toFixed(2)} ${currency}`).join(' / ');
  const summary = await apiGet(request, baseURL, '/api/director/reports/summary', 'director');
  const monthlyText = Object.entries(summary.monthlyRevenueByCurrency).map(([currency, value]) => `${value.toFixed(2)} ${currency}`).join(' / ') || '0.00';
  expect(summary.monthlyRevenueByCurrency.EUR).toBeGreaterThanOrEqual(40);
  expect(monthlyText).not.toEqual(revenueText);
  await expect(page.locator('#director-kpi-revenue')).toHaveText(monthlyText);
  await expect(page.locator('#director-kpi-debtors')).toHaveText(String(summary.debtorCount));
  await expect(page.locator('#director-kpi-period')).toContainText(summary.asOf.slice(0, 4));
  await page.locator('.director-kpi-strip').screenshot({ path: testInfo.outputPath('director-summary.png') });
  await panel.openReport('financial-report', '#payment-table');
  const rowOne = page.locator(`#payment-table tr[data-patient-id="${one.id}"]`);
  const rowTwo = page.locator(`#payment-table tr[data-patient-id="${two.id}"]`);
  await expect(rowOne.locator('td').nth(2)).toHaveText('1000.00 RSD');
  await expect(rowOne.locator('td').nth(3)).toHaveText('400.00 RSD');
  await expect(rowOne.locator('td').nth(4)).toHaveText('600.00 RSD');
  await expect(rowOne.locator('td').nth(5)).toHaveText('40.0%');
  await expect(rowTwo.locator('td').nth(3)).toHaveText('40.00 EUR');
  await expect(rowTwo.locator('td').nth(4)).toHaveText('60.00 EUR');
  await expect(page.locator('#total-revenue')).toHaveText(revenueText);
  await expect(page.locator('#director-kpi-revenue')).toHaveText(monthlyText);
  await expect(page.locator('#financial-report .financial-summary')).toBeVisible();
  expect(await page.locator('#financial-report .financial-summary h3, #financial-report .financial-summary .stat-number').evaluateAll(elements =>
    elements.every(element => element.scrollWidth <= element.clientWidth + 1)
  )).toBe(true);
  await page.locator('#financial-report').screenshot({ path: testInfo.outputPath('financial-report.png') });
  const { download, pdf } = await panel.exportCurrentReport('financial-report');
  await expectDownloadedExcelContains(download, [`(#${one.id})`, `(#${two.id})`, '1000.00 RSD', '400.00 RSD', '600.00 RSD', '40.00 EUR', '60.00 EUR', '40.0%']);
  expectPdfReportContains(pdf, ['400.00 RSD', '40.00 EUR', '40.0%']);
  await panel.backToReports('financial-report');
  await page.route('**/api/director/reports/financial', route => route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'Missing rate', code: 'REPORT_RATE_MISSING' }) }));
  await panel.openReport('financial-report', '#payment-table');
  await expect(page.locator('#payment-table [role="alert"]')).toBeVisible();
  await expect(page.locator('#total-revenue')).toHaveText('Nedostupno');
  await expect(page.locator('#director-kpi-revenue')).toHaveText(monthlyText);
  await expect(page.locator('#financial-report .export-report-excel')).toBeDisabled();
  await page.unroute('**/api/director/reports/financial');
  await page.route('**/api/director/reports/summary', route => route.fulfill({ status: 500, json: { error: 'Summary unavailable' } }));
  await page.locator('[data-retry-financial-report]').click();
  await expect(rowOne.locator('td').nth(3)).toHaveText('400.00 RSD');
  await expect(page.locator('#total-revenue')).toHaveText(revenueText);
  for (const id of ['revenue', 'debt', 'debtors']) {
    await expect(page.locator('#director-kpi-' + id)).toHaveText('Nedostupno');
  }
  await page.unroute('**/api/director/reports/summary');
  await expect(page.locator('#financial-report .export-report-excel')).toBeEnabled();
  await panel.backToReports('financial-report');
  await panel.openReport('patients-report', '#patients-table');
  const patientRows = page.locator('#patients-table tr').filter({ hasText: firstName });
  await expect(patientRows).toHaveCount(2);
  await expect(patientRows.filter({ hasText: `(#${one.id})` })).toContainText('600.00 RSD');
  await expect(patientRows.filter({ hasText: `(#${two.id})` })).toContainText('60.00 EUR');
  const patientExport = await panel.exportCurrentReport('patients-report');
  await expectDownloadedExcelContains(patientExport.download, [`(#${one.id})`, `(#${two.id})`]);
  expectPdfReportContains(patientExport.pdf, [`(#${one.id})`, `(#${two.id})`]);
  await panel.backToReports('patients-report');
  await panel.openReport('procedures-report', '#procedures-table');
  await expect(page.locator('#procedures-table tr').filter({ hasText: procedure })).toContainText('6350.00 RSD');
  await panel.backToReports('procedures-report');
  await page.route('**/api/director/reports/procedures', route => route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'Missing rate' }) }));
  await panel.openReport('procedures-report', '#procedures-table');
  await expect(page.locator('#procedures-table [role="alert"]')).toBeVisible();
  await expect(page.locator('#procedures-report .export-report-excel')).toBeDisabled();
});

test.beforeEach(async ({ page, request, baseURL }) => {
  await cleanupRegressionData(request, baseURL, [TEST_PREFIX]);
  await page.goto("/src/pages/login.html");
  await page.evaluate(() => localStorage.clear());
});

test.afterEach(async ({ request, baseURL }) => {
  await cleanupRegressionData(request, baseURL, [TEST_PREFIX]);
});

async function createExportFixture(request, baseURL, visitDate = "2026-05-11") {
  const stamp = Date.now();
  return createPatientWithRecord(request, baseURL, {
    patient: {
      firstName: `${TEST_PREFIX}${stamp}`,
      lastName: "Patient",
      email: `${TEST_PREFIX.toLowerCase()}.${stamp}@example.com`
    },
    record: {
      visitDate,
      procedure: "Kontrola",
      amount: 432,
      currency: "RSD",
      paymentStatus: "Dugovanje",
      shift: "Prva smena",
      note: `${TEST_PREFIX} export data validation`
    }
  }, "staff");
}

test("staff all-records Excel and PDF exports contain filtered application data", async ({ page, request, baseURL }) => {
  const { fullName } = await createExportFixture(request, baseURL);

  await authenticate(page, "staff");
  const allRecords = new AllRecordsPage(page);
  await allRecords.goto();
  await allRecords.filterByPatient(fullName);
  await allRecords.filterByPaymentStatus("Dugovanje");
  await allRecords.expectPatientVisible(fullName);

  const { download, pdf } = await allRecords.exportFilteredTable();
  await expectDownloadedExcelContains(download, [fullName, "Dugovanje", "RSD", "432.00 RSD"]);
  expectPdfReportContains(pdf, [fullName, "Dugovanje", "RSD", "432.00 RSD"]);
});

test("director financial report exports contain the same cross-role data", async ({ page, request, baseURL }) => {
  const { fullName } = await createExportFixture(request, baseURL);

  await authenticate(page, "director");
  const directorPanel = new DirectorPanelPage(page);
  await directorPanel.goto();
  await directorPanel.openReport("financial-report", "#payment-table");
  await expect(page.locator("#payment-table")).toContainText(fullName);

  const { download, pdf } = await directorPanel.exportCurrentReport("financial-report");
  await expectDownloadedExcelContains(download, [fullName, "432.00 RSD", "0%"]);
  expectPdfReportContains(pdf, [fullName, "432.00 RSD", "0%"]);

  const originalTitle = await page.title();
  const pdfButton = page.locator('#financial-results .export-report-pdf');
  const print = await page.evaluateHandle(() => {
    const original = window.print;
    window.print = () => { throw Error("Print unavailable"); };
    return original;
  });
  const [preview] = await Promise.all([page.waitForEvent("popup"), pdfButton.click()]);
  await expect(page).toHaveTitle(originalTitle);
  await expect(page.locator("#drrosa-print-report")).toHaveCount(0);
  await expect(preview.locator("#drrosa-print-report")).toContainText(fullName);
  await preview.evaluate(() => { window.print = () => { document.body.dataset.didPrint = "yes"; }; });
  await preview.getByRole("button", { name: "Štampaj / Sačuvaj PDF" }).click();
  await expect(preview.locator("body")).toHaveAttribute("data-did-print", "yes");
  await preview.emulateMedia({ media: "print" });
  await expect(preview.locator("#print-actions")).toBeHidden();
  await preview.emulateMedia({ media: "screen" });
  await Promise.all([preview.waitForEvent("close"), preview.getByRole("button", { name: "Zatvori pregled" }).click()]);
  await print.evaluate(original => { window.print = original; });
  await print.dispose();
  await expect(page.locator("#payment-table")).toContainText(fullName);
});

test("director monthly Pazari groups shifts and currencies once per day in the table and exports", async ({ page, request, baseURL }) => {
  // Use a separate year so other suites cannot contribute to these monthly totals.
  const { patient } = await createExportFixture(request, baseURL, "2024-05-11");
  for (const [date, receiptShift, currency, amounts, exchangeRateToRsd] of [
    ["2024-05-11", "Prva smena", "RSD", [100, 200], 1],
    ["2024-05-11", "Prva smena", "EUR", [10], 117],
    ["2024-05-11", "Druga smena", "RSD", [400], 1],
    ["2024-05-11", "Druga smena", "EUR", [20], 117],
    ["2024-05-11", "Smena nepoznata", "USD", [5], 100], // Kurs uplate ostavlja deo duga po kursu šifarnika.
    ["2024-05-12", "Prva smena", "RSD", [50], 1],
    ["2024-06-11", "Druga smena", "RSD", [700], 1]
  ]) {
    await createRecord(request, baseURL, {
      patientId: patient.id, visitDate: date, currency, amount: 0,
      totalAmount: amounts.reduce((sum, amount) => sum + amount, 0),
      paymentParts: amounts.map(amount => ({ amount, currency, exchangeRateToRsd, paymentDate: date, receiptShift })),
      note: TEST_PREFIX
    });
  }

  await authenticate(page, "director");
  const directorPanel = new DirectorPanelPage(page);
  await directorPanel.goto();
  await directorPanel.openReport("excel-report", "#excel-sheet-table");
  const month = page.locator("#excel-month-select");
  const year = page.locator("#excel-year-select");
  const initial = await apiGet(request, baseURL, "/api/director/reports/summary", "director");
  await expect(month).toHaveValue(String(Number(initial.asOf.slice(5, 7)) - 1));
  await expect(year).toHaveValue(initial.asOf.slice(0, 4));
  const periodMenu = page.locator(".excel-report-period label[for='excel-month-select']");
  await periodMenu.locator(".custom-select-button").click();
  await periodMenu.locator(".custom-select-list").getByRole("option", { name: "Maj", exact: true }).click();
  await year.selectOption("2024");
  const table = page.locator("#excel-sheet-table");
  const dailyRows = table.locator("tbody tr");
  await expect(table.locator("thead th")).toHaveText([
    "Dan", "I smena RSD", "I smena EUR", "II smena RSD", "II smena EUR", "Ostale uplate",
    "Dug RSD", "Dug EUR", "Dug USD", "Naplaćeno RSD", "Naplaćeno EUR", "Protivvrednost naplate (RSD)", "Poreklo datuma"
  ]);
  await expect(dailyRows.locator("td:first-child")).toHaveText(["11", "12", "Ukupno"]);
  await expect(dailyRows.first().locator("td")).toHaveText([
    "11", "300,00", "10,00", "400,00", "20,00", "Smena nepoznata · 5,00 USD",
    "432,00", "0,00", "0,37", "700,00", "30,00", "4.710,00", "Datum posete / Datum uplate"
  ]);
  await expect(dailyRows.last().locator("td").nth(11)).toHaveText("4.760,00");
  await month.selectOption("5");
  await expect(table.locator("caption")).toHaveText("PAZARI · Jun 2024.");
  await expect(dailyRows.locator("td:first-child")).toHaveText(["11", "Ukupno"]);
  await expect(dailyRows.first().locator("td").nth(3)).toHaveText("700,00");
  await month.selectOption("4");
  await expect(dailyRows.locator("td:first-child")).toHaveText(["11", "12", "Ukupno"]);

  const { download, pdf } = await directorPanel.exportCurrentReport("excel-report", { renderPdf: true });
  await expectDownloadedExcelContains(download, ["PAZARI", "Maj 2024.", "I smena RSD", "II smena EUR", "4.710,00", "4.760,00"]);
  expectPdfReportContains(pdf, ["PAZARI", "Maj 2024.", "I smena RSD", "II smena EUR", "Poreklo datuma", "4.710,00", "4.760,00"]);
  expect(pdf.days).toEqual(["11", "12", "Ukupno"]);
  const document = pdf.bytes.toString("latin1");
  expect(document.startsWith("%PDF")).toBe(true);
  const pageBox = document.match(/\/MediaBox\s*\[0 0 ([\d.]+) ([\d.]+)\]/);
  expect(pageBox).not.toBeNull();
  expect(Number(pageBox[1])).toBeGreaterThan(Number(pageBox[2]));
});

test("report period follows Belgrade midnight and keeps the annual and monthly views consistent", async ({ page }) => {
  const browserClock = await page.context().newCDPSession(page);
  await browserClock.send("Emulation.setTimezoneOverride", { timezoneId: "UTC" });
  await page.clock.setFixedTime(new Date("2026-12-31T22:59:30Z"));
  await authenticate(page, "director");
  await page.evaluate(serverTime => {
    const session = JSON.parse(localStorage.getItem("drrosa-session"));
    session.clockOffsetMs = serverTime - Date.now();
    localStorage.setItem("drrosa-session", JSON.stringify(session));
  }, Date.now());
  const reportYearQueries = [];
  let releaseYear;
  await page.route(/\/api\/director\/reports\/monthly\?year=/, async route => {
    const year = new URL(route.request().url()).searchParams.get("year");
    reportYearQueries.push(year);
    if (year === "2025") {
      await new Promise(resolve => { releaseYear = resolve; });
    }
    const months = Array.from({ length: 12 }, () => ({
      received: 0, work: 0, debt: 0, expense: 0, receipts: [], balances: [], services: [], expenses: []
    }));
    for (const [i, paid] of [[0, 120], [11, 340]]) {
      const date = `${year}-${i === 0 ? "01" : "12"}-01`;
      Object.assign(months[i], {
        received: paid, work: paid * 2, debt: paid / 2, expense: paid / 4,
        receipts: [{ date, shift: "Prva smena", currency: "RSD", amount: paid, rsd: paid }],
        services: [{ date, activity: "Protetika", label: "Probna usluga", count: 1, amount: paid * 2 }],
        expenses: [{ date, label: "Probni izlaz", currency: "RSD", amount: paid / 4, rsd: paid / 4 }]
      });
    }
    await route.fulfill({ json: { asOf: "2027-01-01", firstYear: 2018, months } });
  });
  const directorPanel = new DirectorPanelPage(page);
  await directorPanel.goto();
  await directorPanel.openReport("excel-report", "#excel-sheet-table");
  const report = page.locator("#excel-report");
  const month = report.locator("#excel-month-select");
  const year = report.locator("#excel-year-select");
  const caption = report.locator("caption");
  const summary = report.locator("#excel-report-summary strong");
  const excel = report.locator(".export-report-excel");
  await expect(month).toHaveValue("11");
  await expect(year).toHaveValue("2026");
  await expect(caption).toContainText("Decembar 2026.");
  await expect(year.locator("option").first()).toHaveText("2027");
  await expect(year.locator("option").last()).toHaveText("2018");
  await expect(month.locator("option")).toHaveCount(12);
  await expect(summary.first()).toHaveText("340,00 RSD");

  await month.selectOption("10");
  await expect(report.locator("table")).toContainText("Nema podataka");
  await expect(excel).toBeDisabled();
  expect(reportYearQueries).toEqual(["2026"]);
  await page.clock.setFixedTime(new Date("2026-12-31T23:00:30Z"));
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(month).toHaveValue("10");
  await expect(year).toHaveValue("2026");
  await report.getByRole("button", { name: "Tekući mesec", exact: true }).click();
  await expect(month).toHaveValue("0");
  await expect(year).toHaveValue("2027");
  await expect(caption).toContainText("Januar 2027.");
  await expect(summary.first()).toHaveText("120,00 RSD");

  await report.getByRole("button", { name: "Protetika", exact: true }).click();
  await expect(report.locator("table")).toContainText("Probna usluga");
  await expect(report.locator("tbody tr").first().locator("td").first()).toHaveText("1");
  await report.getByRole("button", { name: "Troškovi", exact: true }).click();
  await expect(report.locator("table")).toContainText("Probni izlaz");
  await expect(report.locator("tbody tr").first().locator("td").first()).toHaveText("1");
  await report.getByRole("button", { name: "Ukupno", exact: true }).click();
  await expect(month).toBeDisabled();
  await expect(year).toHaveValue("2027");
  await expect(caption).toHaveText("Ukupno · Cela godina · 2027");
  await expect(summary).toHaveText(["460,00 RSD", "920,00 RSD", "230,00 RSD", "115,00 RSD"]);
  await expect(report.locator("tbody tr")).toHaveCount(13);
  await expect(report.locator("tbody tr").last().locator("td").nth(1)).toHaveText("460,00");
  expect(reportYearQueries).toEqual(["2026", "2027"]);

  await year.selectOption("2025");
  await expect(excel).toBeDisabled();
  await expect(report.locator(".export-report-pdf")).toBeDisabled();
  await expect(report.locator("table")).toContainText("Učitavanje");
  await expect.poll(() => typeof releaseYear).toBe("function");
  await year.selectOption("2027");
  await expect(caption).toContainText("2027");
  const delayed = page.waitForResponse(response => response.url().endsWith("/monthly?year=2025"));
  releaseYear();
  await delayed;
  await expect(caption).toHaveText("Ukupno · Cela godina · 2027");
  const { download, pdf } = await directorPanel.exportCurrentReport("excel-report");
  await expectDownloadedExcelContains(download, ["Cela godina · 2027", "Januar", "Decembar", "460,00", "115,00"]);
  expectPdfReportContains(pdf, ["Cela godina · 2027", "Januar", "Decembar", "460,00", "115,00"]);
  await report.getByRole("button", { name: "PAZARI", exact: true }).click();
  await expect(month).toBeEnabled();
  await expect(month).toHaveValue("0");
  await expect(year).toHaveValue("2027");

  // Return to automatic mode before a second simulated crossing.
  await page.clock.setFixedTime(new Date("2026-12-31T22:59:45Z"));
  await report.getByRole("button", { name: "Tekući mesec", exact: true }).click();
  await expect(caption).toContainText("Decembar 2026.");
  await page.clock.setFixedTime(new Date("2026-12-31T23:00:45Z"));
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(caption).toContainText("Januar 2027.");
  await expect(month).toHaveValue("0");
  await expect(year).toHaveValue("2027");
  await expect(year.locator("option").first()).toHaveText("2028");

  await month.selectOption("10");
  await report.getByRole("button", { name: /Nazad na izveštaje/ }).click();
  await directorPanel.openReport("excel-report", "#excel-sheet-table");
  await expect(month).toHaveValue("0");
  await expect(year).toHaveValue("2027");
  await expect(caption).toContainText("Januar 2027.");

  await page.setViewportSize({ width: 375, height: 812 });
  await expect(report.locator("#excel-current-period")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(376);
});

test("legal JSON download verifies every table and reports an interrupted response", async ({ page }) => {
  await authenticate(page, "director");
  const panel = new DirectorPanelPage(page);
  await panel.goto();
  await page.locator('[data-report-id="backup-security-report"]').click();
  const button = page.locator("#legal-export-btn");
  const acceptPassword = () => page.once("dialog", dialog => dialog.accept(credentialsFor("director").password));
  acceptPassword();
  const [download] = await Promise.all([page.waitForEvent("download"), button.click()]);
  const stream = await download.createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  expect(result.meta.complete).toBe(true);
  for (const [key,n] of Object.entries(result.meta.counts)) expect(result[key]).toHaveLength(n);
  await page.route('**/api/director/legal-export', route => route.fulfill({ status: 200, contentType: "application/json", body: '{"patients":[' }));
  acceptPassword();
  await button.click();
  await expect(page.locator("#security-message")).toContainText("nije kompletan");
});

for (const scenario of ["committed-incomplete-json", "offline-verification", "request-lost"]) {
  test(`daily cash recovers ${scenario} without submitting the same change twice`, async ({ page }) => {
    await authenticate(page, "director");
    const panel = new DirectorPanelPage(page);
    await panel.goto();
    await panel.openReport("daily-cash-report", "#daily-cash-auto-table");
    await page.locator("#daily-cash-toggle-manual").click();
    const amount = page.locator('#daily-cash-lines-table input[data-currency="RSD"]').first();
    const save = page.locator("#daily-cash-save");
    const message = page.locator("#daily-cash-message");
    const value = String(Number(await amount.inputValue()) + 7);
    await amount.fill(value);
    let writes = 0;
    let reads = 0;
    await page.route("**/api/director/daily-cash-report**", async route => {
      if (route.request().method() === "PUT") {
        writes++;
        if (scenario === "request-lost") return route.abort();
        const response = await route.fetch();
        expect(response.status()).toBe(200);
        if (scenario === "offline-verification") return route.abort();
        return route.fulfill({ response, body: '{"id":' });
      }
      reads++;
      if (scenario === "offline-verification" && reads === 1) return route.abort();
      return route.continue();
    });
    await save.click();
    if (scenario === "offline-verification") {
      await expect(save).toHaveText("Proveri upis");
      await expect(amount).toHaveValue(value);
      await expect(amount).toBeDisabled();
      await save.click();
    }
    if (scenario === "request-lost") {
      await expect(message).toContainText("Upis nije potvrđen");
      await expect(amount).toBeEnabled();
      await expect(amount).toHaveValue(value);
      const activeDate = await page.locator("#daily-cash-date").inputValue();
      page.once("dialog", dialog => dialog.dismiss());
      await page.locator("#daily-cash-report .back-to-reports").click();
      await expect(page.locator("#daily-cash-date")).toHaveValue(activeDate);
      await expect(amount).toBeVisible();
    } else {
      await expect(message).toContainText("Provereno u bazi");
      await expect(amount).toHaveValue(value);
      await expect(amount).toBeEnabled();
    }
    expect(writes).toBe(1);
    expect(reads).toBe(scenario === "offline-verification" ? 2 : 1);
  });
}

test("changing cash filters protects unsaved amounts and requires loading the selected report", async ({ page }) => {
  await authenticate(page, "director");
  const panel = new DirectorPanelPage(page);
  await panel.goto();
  await panel.openReport("daily-cash-report", "#daily-cash-auto-table");
  await page.locator("#daily-cash-toggle-manual").click();
  const amount = page.locator('#daily-cash-lines-table input[data-currency="RSD"]').first();
  const date = page.locator("#daily-cash-date");
  const original = await date.inputValue();
  await amount.fill("123");
  const changeDate = () => date.evaluate(input => {
    input.value = "2082-04-02";
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  page.once("dialog", dialog => dialog.dismiss());
  await changeDate();
  await expect(date).toHaveValue(original);
  await expect(amount).toHaveValue("123");
  page.once("dialog", dialog => dialog.accept());
  await changeDate();
  await expect(page.locator("#daily-cash-save")).toBeDisabled();
  await expect(page.locator("#daily-cash-lines-table tr")).toHaveCount(0);
  await page.locator("#daily-cash-load").click();
  await expect(page.locator("#daily-cash-save")).toBeEnabled();
  await expect(amount).not.toHaveValue("123");
});

test("director daily cash export includes debtor details", async ({ page, request, baseURL }) => {
  const { fullName } = await createExportFixture(request, baseURL);

  await authenticate(page, "director");
  const directorPanel = new DirectorPanelPage(page);
  await directorPanel.goto();
  await directorPanel.openReport("daily-cash-report", "#daily-cash-auto-table");
  await page.locator("#daily-cash-date").evaluate((input, value) => {
    input.value = value;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }, "2026-05-11");
  await page.locator("#daily-cash-load").click();
  await expect(page.locator("#daily-cash-debts-table")).toContainText(fullName);

  const { download, pdf } = await directorPanel.exportCurrentReport("daily-cash-report");
  await expectDownloadedExcelContains(download, ["DUŽNICI", fullName, "Kontrola", "432.00"]);
  expectPdfReportContains(pdf, ["DUŽNICI", fullName, "Kontrola", "432.00"]);
});
