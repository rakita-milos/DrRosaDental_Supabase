const fs = require("fs/promises");
const { expect } = require("@playwright/test");

async function downloadText(download) {
  const path = await download.path();
  expect(path, "download path should be available").toBeTruthy();
  return fs.readFile(path, "utf8");
}

function stripHtml(value) {
  return String(value || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function expectDownloadedExcelContains(download, texts) {
  const raw = await downloadText(download);
  const normalized = stripHtml(raw);
  for (const text of texts) {
    expect(normalized).toContain(text);
  }
}

async function capturePdfReport(page, button, { renderPdf = false } = {}) {
  const originalTitle = await page.title();
  const pageCount = page.context().pages().length;
  await button.scrollIntoViewIfNeeded();
  const originalScroll = await page.evaluate(() => window.scrollY);
  const print = await page.evaluateHandle(() => {
    const original = window.print;
    let calls = 0;
    window.print = () => { calls++; };
    return { calls: () => calls, restore: () => { window.print = original; } };
  });
  const report = page.locator("#drrosa-print-report");
  try {
    await button.click();
    expect(await print.evaluate(stub => stub.calls())).toBe(1);
    expect(page.context().pages()).toHaveLength(pageCount);
    await expect(report).toHaveCount(1);
    await expect(report).toBeHidden();
    const text = await report.textContent();
    const days = await report.locator("tbody tr td:first-child").allTextContents();
    const bytes = renderPdf ? await page.pdf({ preferCSSPageSize: true }) : null;
    return { text, days, bytes };
  } finally {
    await print.evaluate(stub => {
      stub.restore();
      window.dispatchEvent(new Event("afterprint"));
    });
    await print.dispose();
    await expect(report).toHaveCount(0);
    await expect(page).toHaveTitle(originalTitle);
    expect(await page.evaluate(() => window.scrollY)).toBe(originalScroll);
  }
}

function expectPdfReportContains(pdf, texts) {
  for (const text of texts) expect(pdf.text).toContain(text);
}

module.exports = {
  expectDownloadedExcelContains,
  capturePdfReport,
  expectPdfReportContains
};
