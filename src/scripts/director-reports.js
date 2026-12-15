let cachedRecords = [];
const reportExports = {};
let activeExcelSheet = "PAZARI";
let codebookItems = [];
let doctorAdminItems = [];
let doctorGoogleColors = [];
let currentDailyCashReport = null;
let cashRequest = 0;
let cashDirty = false;
let pendingCashSave = null;
let googleOAuthReconnectMode = false;
const escapeHtml = window.DrRosaSecurity.escapeHtml;
const escapeAttribute = window.DrRosaSecurity.escapeAttribute;
const procedureCatalog = window.DrRosaProcedureCatalog;
const MONTHS = ["Januar", "Februar", "Mart", "April", "Maj", "Jun", "Jul", "Avgust", "Septembar", "Oktobar", "Novembar", "Decembar"];
const EXCEL_ACTIVITY_SHEETS = [
  "Pregledi i dijagnostika",
  "Preventivna stomatologija",
  "Konzervativna stomatologija",
  "Endodoncija",
  "Decja stomatologija",
  "Oralna hirurgija",
  "Parodontologija",
  "Protetika",
  "Estetska stomatologija",
  "Okluzija i splint terapija"
];
const CODEBOOK_LABELS = {
  activity: "Delatnosti",
  procedure: "Postupci",
  visit_status: "Statusi posete",
  payment_status: "Statusi placanja",
  currency: "Valute",
  shift: "Smene",
  payment_method: "Načini plaćanja",
  cash_report_item: "Stavke kase"
};
const CODEBOOK_DESCRIPTIONS = {
  activity: "Grupe stomatoloskih usluga koje se koriste za postupke.",
  procedure: "Pojedinacni postupci i cene po delatnostima.",
  visit_status: "Status pregleda ili posete pacijenta.",
  payment_status: "Status naplate za posete i dugovanja.",
  currency: "Valute dostupne pri unosu placanja.",
  shift: "Smene rada ordinacije sa vremenom i danima.",
  payment_method: "Nacini placanja",
  cash_report_item: "Rucne stavke dnevne kase kao kurir, materijal i tehnicar."
};
const WEEKDAY_LABELS = {
  monday: "Ponedeljak",
  tuesday: "Utorak",
  wednesday: "Sreda",
  thursday: "Četvrtak",
  friday: "Petak",
  saturday: "Subota",
  sunday: "Nedelja"
};
let activeCodebookType = "activity";

async function checkDirectorAccess() {
  const session = await window.DrRosaApi.verifySession("director");
  if (!session) {
    window.DrRosaApi.redirectToLogin();
    return null;
  }

  document.getElementById("logout-btn").addEventListener("click", () => {
    window.DrRosaApi.logout().catch(() => {}).finally(() => {
      window.DrRosaApi.redirectToLogin();
    });
  });

  return session;
}

function formatDate(dateString) {
  if (!dateString) return "-";
  return window.DrRosaDateUtils.formatDate(dateString);
}

function formatPositiveCurrencyAmounts(amounts) {
  return Object.entries(amounts).filter(([, amount]) => amount > 0)
    .map(([currency, amount]) => window.DrRosaCurrencyUtils
      ? window.DrRosaCurrencyUtils.formatMoney(amount, currency) : `${amount.toFixed(2)} ${currency}`);
}

function formatCurrencyAmounts(amounts) {
  return formatPositiveCurrencyAmounts(amounts).join(" / ") || "0.00";
}

function startsAtValue(appointment) {
  return appointment?.startsAt || appointment?.starts_at;
}

function appointmentPatientId(appointment) {
  return appointment?.patientId || appointment?.patient_id;
}

function activeUpcomingAppointments(appointments = []) {
  const now = Date.now();
  return appointments.filter(appointment => {
    const startsAt = new Date(startsAtValue(appointment)).getTime();
    const status = String(appointment.status || "").toLowerCase();
    return Number.isFinite(startsAt) && startsAt >= now && !["cancelled", "completed", "no_show"].includes(status);
  });
}

function renderDirectorKpis({ records = [], patients = [], doctors = [], appointments = [] } = {}) {
  const upcoming = activeUpcomingAppointments(appointments);
  const weekEnd = Date.now() + 7 * 24 * 60 * 60 * 1000;
  const weekAppointments = upcoming.filter(appointment => new Date(startsAtValue(appointment)).getTime() <= weekEnd).length;
  const patientIdsWithUpcoming = new Set(upcoming.map(appointmentPatientId).filter(Boolean).map(String));
  const patientIds = patients.length
    ? patients.map(patient => patient.id).filter(Boolean).map(String)
    : Array.from(new Set(records.map(record => record.patientId).filter(Boolean).map(String)));
  const noFollowup = patientIds.filter(id => !patientIdsWithUpcoming.has(id)).length;
  const values = {
    "director-kpi-patients": String(patients.length || new Set(records.map(record => record.patient).filter(Boolean)).size),
    "director-kpi-doctors": String(doctors.length || new Set(records.map(record => record.doctor).filter(Boolean)).size),
    "director-kpi-no-followup": String(noFollowup),
    "director-kpi-week-appointments": String(weekAppointments)
  };
  Object.entries(values).forEach(([id, value]) => {
    const element = document.getElementById(id);
    if (element) element.textContent = value;
  });
}

let summaryRequest = 0;
let summaryDay;

async function loadFinancialKpis() {
  const request = ++summaryRequest;
  const summary = await getReport("summary");
  if (request !== summaryRequest) return;
  const valid = summary?.monthlyRevenueByCurrency && summary.totalDebtByCurrency &&
    Number.isInteger(summary.debtorCount) && /^\d{4}-\d{2}-\d{2}$/.test(summary.asOf);
  summaryDay = valid ? summary.asOf : null;
  document.getElementById("director-kpi-revenue").textContent = valid
    ? formatCurrencyAmounts(summary.monthlyRevenueByCurrency) : "Nedostupno";
  document.getElementById("director-kpi-period").textContent = valid
    ? `${MONTHS[Number(summary.asOf.slice(5, 7)) - 1]} ${summary.asOf.slice(0, 4)}.` : "";
  document.getElementById("director-kpi-debt").textContent = valid
    ? formatCurrencyAmounts(summary.totalDebtByCurrency) : "Nedostupno";
  document.getElementById("director-kpi-debtors").textContent = valid ? summary.debtorCount : "Nedostupno";
}

function showReports() {
  if (document.getElementById('daily-cash-report').classList.contains('active')) {
    if (!canLeaveCash()) return;
    clearCashReport();
  }
  document.getElementById("reports-grid").style.display = "grid";
  document.querySelectorAll(".report-content").forEach(el => el.classList.remove("active"));
}

function showCodebookList() {
  document.querySelectorAll(".report-content").forEach(el => el.classList.remove("active"));
  document.getElementById("reports-grid").style.display = "none";
  document.getElementById("admin-codebooks-report").classList.add("active");
  renderCodebookGrid();
}

async function showReport(reportId) {
  document.getElementById("reports-grid").style.display = "none";
  document.querySelectorAll(".report-content").forEach(el => el.classList.remove("active"));
  document.getElementById(reportId).classList.add("active");

  if (reportId === "financial-report") await loadFinancialReport();
  if (reportId === "patients-report") await loadPatientsReport();
  if (reportId === "doctors-report") await loadDoctorsReport();
  if (reportId === "procedures-report") await loadProceduresReport();
  if (reportId === "excel-report") {
    selectedReportMonth = null;
    selectedReportYear = null;
    await loadExcelReport({ refresh: true });
  }
  if (reportId === "daily-cash-report") await loadDailyCashReport();
  if (reportId === "public-booking-report") await loadPublicBookingSettings();
  if (reportId === "admin-codebooks-report") await loadCodebooksAdmin();
  if (reportId === "google-calendar-report") await loadGoogleCalendarSettings();
  if (reportId === "backup-security-report") await loadBackupSecurity();
}

window.showReports = showReports;
window.showReport = showReport;

function initializeReports() {
  const reports = [
    { id: "financial-report", tone: "blue", icon: "RSD", title: "Finansijski Izveštaj", description: "Prihodi, naplata i dugovanja" },
    { id: "patients-report", tone: "green", icon: "PAC", title: "Pacijenti", description: "Rast, retencija i statusi pacijenata" },
    { id: "doctors-report", tone: "teal", icon: "DR", title: "Doktori", description: "Produktivnost i opterecenje tima" },
    { id: "procedures-report", tone: "orange", icon: "ORD", title: "Postupci", description: "Usluge, ucestalost i prosečna cena posete" },
    { id: "excel-report", tone: "blue", icon: "TAB", title: "Izveštaji po tabovima", description: "PAZARI, hirurgija, protetika, ortodoncija, troškovi i ukupno" },
    { id: "daily-cash-report", tone: "green", icon: "KAS", title: "Dnevna kasa", description: "Fizicki novac, izlazi i ostatak po danu" },
    { id: "public-booking-report", tone: "green", icon: "ONL", title: "Onlajn zakazivanje", description: "Uključi ili isključi javnu formu za termine" },
    { id: "google-calendar-report", tone: "green", icon: "GCal", title: "Google Calendar", description: "Nalog ordinacije, kalendar i status sinhronizacije" },
    { id: "backup-security-report", tone: "orange", icon: "SEC", title: "Rezervne kopije i bezbednost", description: "Rezervna kopija baze, restore, sesije, 2FA i audit log" }
  ];

  reports.push({ id: "admin-codebooks-report", tone: "teal", icon: "ADM", title: "Admin šifarnici", description: "Delatnosti, postupci, statusi, valute i smene" });

  const reportGroups = [
    { title: "Finansije", ids: ["financial-report", "excel-report", "daily-cash-report"] },
    { title: "Operativa", ids: ["patients-report", "doctors-report", "procedures-report"] },
    { title: "Podešavanja", ids: ["public-booking-report", "google-calendar-report", "admin-codebooks-report"] },
    { title: "Sigurnost", ids: ["backup-security-report"] }
  ];

  document.getElementById("reports-grid").innerHTML = reportGroups.map(group => {
    const items = group.ids.map(id => reports.find(report => report.id === id)).filter(Boolean);
    return `
      <section class="director-report-group" aria-label="${group.title}">
        <h3>${group.title}</h3>
        <div class="director-report-group-grid">
          ${items.map(report => `
            <button class="report-card report-card-${report.tone}" type="button" data-report-id="${report.id}">
              <span class="report-icon">${report.icon}</span>
              <span class="report-title">${report.title}</span>
              <span class="report-description">${report.description}</span>
            </button>
          `).join("")}
        </div>
      </section>
    `;
  }).join("");
}

function initializeReportNavigation() {
  document.getElementById("reports-grid").addEventListener("click", event => {
    const card = event.target.closest("[data-report-id]");
    if (!card) return;
    showReport(card.dataset.reportId);
  });

  document.querySelectorAll(".back-to-reports").forEach(button => {
    button.addEventListener("click", showReports);
  });

  document.querySelector(".back-to-codebooks")?.addEventListener("click", showCodebookList);
}

function initializeExportActions() {
  const exportableReports = new Set([
    "financial-report",
    "patients-report",
    "doctors-report",
    "procedures-report",
    "excel-report",
    "daily-cash-report"
  ]);

  document.querySelectorAll(".report-content > .section-header").forEach(header => {
    const report = header.closest(".report-content");
    if (!report || !exportableReports.has(report.id)) return;
    if (header.querySelector(".export-actions")) return;
    const actions = document.createElement("div");
    actions.className = "export-actions";
    actions.innerHTML = `
      <button class="secondary-btn export-report-excel" type="button">Excel</button>
      <button class="secondary-btn export-report-pdf" type="button">PDF</button>
    `;
    const target = report.id === "financial-report" ? document.getElementById("financial-results") : header;
    target.appendChild(actions);
  });

  document.querySelectorAll(".export-report-excel, .export-report-pdf").forEach(button => {
    button.addEventListener("click", () => {
      const data = reportExports[button.closest(".report-content").id];
      if (!data?.headers.length) return;
      const details = data.filters ? [`Datum izveštaja ${formatDate(todayIsoDate())}.`, ...data.filters] : [];
      const exportReport = button.classList.contains("export-report-excel")
        ? window.DrRosaExport.exportExcel : window.DrRosaExport.exportPdf;
      exportReport(data.title, data.headers, data.rows, details);
    });
  });
}

async function getReport(type) {
  if (!window.DrRosaApi.getSession?.()) return null;
  try {
    return await window.DrRosaApi.getDirectorReport(type);
  } catch (error) {
    console.error(`${type} report API error:`, error);
    return null;
  }
}

let setFinancialPatients;
let financialRequest = 0;
const financialHeaders = ["Pacijent", "Broj pregleda", "Ukupan iznos", "Plaćeno", "Dugovanje", "Procenat"];

function foldFinancialName(value) {
  return value.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/g, "dj");
}

function initializeFinancialFilters() {
  const search = document.getElementById("financial-search");
  const debt = document.getElementById("financial-debt");
  const clear = document.getElementById("financial-clear");
  const toggle = document.getElementById("financial-toggle");
  const list = document.getElementById("financial-options");
  const measure = document.getElementById("financial-picker-measure");
  const caption = document.getElementById("financial-selected-caption");
  const picker = search.closest(".financial-picker");
  const section = search.closest(".financial-patient-section");
  const collator = new Intl.Collator("sr-Latn", { sensitivity: "base" });
  let patients = [];
  let matches = [];
  let selectedId = null;
  let active = null;
  let naturalScrollLimit = null;

  function fitOpenList() {
    if (list.hidden) return;
    const height = window.visualViewport?.height ?? window.innerHeight;
    window.DrRosaUi.fitDropdownToViewport(picker, list, Math.min(360, 0.42 * height));
  }

  function updateSelectedCaption() {
    if (selectedId === null || search.disabled) {
      caption.hidden = true;
      return;
    }
    const available = search.clientWidth - parseFloat(getComputedStyle(search).paddingLeft);
    caption.hidden = available <= 0 || measure.getBoundingClientRect().width <= available;
  }

  function highlight(option) {
    active?.classList.remove("highlighted");
    active = option;
    if (!option) {
      search.removeAttribute("aria-activedescendant");
      return;
    }
    option.classList.add("highlighted");
    search.setAttribute("aria-activedescendant", option.id);
    window.DrRosaUi.revealDropdownOption(list, option);
  }

  function close() {
    highlight(null);
    list.hidden = true;
    search.setAttribute("aria-expanded", "false");
    toggle.setAttribute("aria-expanded", "false");
  }

  function showOptions() {
    highlight(null);
    const all = !search.value.trim() || selectedId !== null;
    const options = matches.map(row => {
      const amounts = formatPositiveCurrencyAmounts(row.debt)
        .map(value => `<span class="financial-amount">${escapeHtml(value)}</span>`).join(" ");
      const balance = row.hasDebt ? `<span>Dug</span> ${amounts}` : "Plaćeno";
      return `<div role="option" class="patient-autocomplete-option" id="financial-option-${row.patientId}"
          data-patient-id="${row.patientId}" aria-selected="${row.patientId === selectedId}">
        <span class="financial-patient-details">${escapeHtml(row.patient)}<small>Karton #${row.patientId}</small></span>
        <span class="financial-balance ${row.hasDebt ? "due" : ""}">${balance}</span>
      </div>`;
    });
    if (all) options.unshift(`<div role="option" class="patient-autocomplete-option" id="financial-option-all"
      aria-selected="${selectedId === null}">Svi pacijenti</div>`);
    if (!matches.length) options.push('<div class="patient-autocomplete-empty">Nema pacijenata za prikaz.</div>');
    list.innerHTML = options.join("");
    list.scrollTop = 0;
    list.hidden = false;
    fitOpenList();
    search.setAttribute("aria-expanded", "true");
    toggle.setAttribute("aria-expanded", "true");
  }

  function open() {
    if (!search.disabled && list.hidden) showOptions();
  }

  function applyFilters() {
    if (search.disabled) return;
    const scrollTop = window.scrollY;
    const query = search.value.trim();
    const terms = selectedId === null && query ? foldFinancialName(query).split(/\s+/) : [];
    matches = patients.filter(row => {
      if (debt.value && (debt.value === "yes") !== row.hasDebt) return false;
      return terms.every(term => /^#?\d+$/.test(term)
        ? String(row.patientId) === term.replace(/^#/, "") : row.searchName.includes(term));
    });
    // A chosen chart is an exact filter even when the debt filter excludes it.
    const rows = selectedId === null ? matches : matches.filter(row => row.patientId === selectedId);
    clear.hidden = !search.value;
    measure.textContent = caption.textContent = selectedId === null ? "" : query;
    updateSelectedCaption();
    renderFinancialTable(rows, patients.length, query, debt.selectedOptions[0].textContent);
    section.style.minBlockSize = "";
    const viewport = document.scrollingElement;
    const scrollLimit = viewport.scrollHeight - viewport.clientHeight;
    naturalScrollLimit = null;
    if (scrollTop > scrollLimit) {
      // Reserve only the space lost when the filtered results shortened the page.
      naturalScrollLimit = scrollLimit;
      section.style.minBlockSize = `${section.getBoundingClientRect().height + Math.ceil(scrollTop - scrollLimit)}px`;
      window.scrollTo({ top: scrollTop, behavior: "instant" });
    }
  }

  function selectPatient(row) {
    selectedId = row?.patientId ?? null;
    search.value = row ? `${row.patient} (#${row.patientId})` : "";
    search.focus({ preventScroll: true });
    close();
    applyFilters();
  }

  function choose(option) {
    if (option.id === "financial-option-all") return selectPatient(null);
    const row = matches.find(item => item.patientId === Number(option.dataset.patientId));
    if (row) selectPatient(row);
  }

  search.addEventListener("focus", open);
  search.addEventListener("click", () => {
    if (selectedId !== null) search.select();
    open();
  });
  search.addEventListener("input", () => {
    selectedId = null;
    applyFilters();
    showOptions();
  });
  search.addEventListener("keydown", event => {
    if (event.isComposing) return;
    if (event.key === "Escape" || event.key === "Tab") return close();
    if (event.key === "Enter" && !list.hidden) {
      event.preventDefault();
      if (active) choose(active);
      else if (matches.length === 1) selectPatient(matches[0]);
      else close();
      return;
    }
    if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
    event.preventDefault();
    open();
    const down = event.key === "ArrowDown";
    const next = active ? (down ? active.nextElementSibling : active.previousElementSibling)
      : (down ? list.firstElementChild : list.lastElementChild);
    if (next?.matches('[role="option"]')) highlight(next);
  });
  // Keep keyboard focus on the combobox while clicking its menu or arrow.
  picker.addEventListener("mousedown", event => {
    if (event.target !== search) event.preventDefault();
  });
  search.addEventListener("blur", close);
  window.addEventListener("scroll", () => {
    if (naturalScrollLimit !== null && window.scrollY <= naturalScrollLimit) {
      section.style.minBlockSize = "";
      naturalScrollLimit = null;
    }
    fitOpenList();
  }, { passive: true });
  window.addEventListener("resize", fitOpenList);
  window.visualViewport?.addEventListener("resize", fitOpenList);
  new ResizeObserver(updateSelectedCaption).observe(search);
  toggle.addEventListener("click", () => {
    if (!list.hidden) return close();
    search.focus({ preventScroll: true });
    open();
  });
  list.addEventListener("click", event => {
    const option = event.target.closest('[role="option"]');
    if (option) choose(option);
  });
  clear.addEventListener("click", () => selectPatient(null));
  debt.addEventListener("change", () => {
    close();
    applyFilters();
  });
  document.getElementById("financial-reset").addEventListener("click", () => {
    debt.value = "";
    debt.dispatchEvent(new Event("drrosa-select-value"));
    selectPatient(null);
  });

  return rows => {
    close();
    section.style.minBlockSize = "";
    naturalScrollLimit = null;
    list.replaceChildren();
    matches = [];
    patients = (rows || []).filter(row => row.visits > 0 && Number.isInteger(row.patientId))
      .map(row => ({ ...row, searchName: foldFinancialName(row.patient),
        hasDebt: Object.values(row.debt).some(amount => amount > 0) }))
      .sort((a, b) => collator.compare(a.patient, b.patient) || a.patientId - b.patientId);
    search.disabled = toggle.disabled = clear.disabled = !rows;
    if (rows) applyFilters();
    else caption.hidden = true;
  };
}

function setFinancialExport(data) {
  reportExports["financial-report"] = data;
  document.querySelectorAll("#financial-results .export-actions button").forEach(button => {
    button.disabled = !data;
  });
}

function financialTotals(rows) {
  const total = { visits: 0, amount: {}, paid: {}, debt: {}, priceRsd: 0, paidRsd: 0 };
  for (const row of rows) {
    total.visits += row.visits;
    for (const key of ["amount", "paid", "debt"]) {
      for (const [currency, value] of Object.entries(row[key])) {
        const sum = (total[key][currency] || 0) + value;
        total[key][currency] = Math.round(sum * 100) / 100;
      }
    }
    total.priceRsd += row.priceRsd;
    total.paidRsd += row.paidRsd;
  }
  total.percentage = (total.priceRsd > 0 ? total.paidRsd / total.priceRsd * 100 : 0).toFixed(1);
  return total;
}

function financialCells(row) {
  return [row.visits, formatCurrencyAmounts(row.amount), formatCurrencyAmounts(row.paid),
    formatCurrencyAmounts(row.debt), row.percentage + "%"];
}

function financialValuesHtml(values) {
  return values.map((value, i) =>
    `<td data-label="${financialHeaders[i + 1]}">${escapeHtml(value)}</td>`).join("");
}

function renderFinancialTable(rows, patientCount, search, debtLabel) {
  const table = document.getElementById("payment-table");
  const footer = document.getElementById("financial-totals");
  document.getElementById("financial-count").textContent =
    `Prikazano ${rows.length} od ${patientCount} pacijenata`;
  if (!rows.length) {
    table.innerHTML = '<tr><td colspan="6" class="empty-row">Nema rezultata za prikaz.</td></tr>';
    footer.replaceChildren();
    setFinancialExport(null);
    return;
  }

  const exportRows = [];
  table.innerHTML = rows.map(row => {
    const cells = financialCells(row);
    exportRows.push([`${row.patient} (#${row.patientId})`, ...cells]);
    return `<tr data-patient-id="${escapeAttribute(row.patientId)}"><td>${escapeHtml(row.patient)}<small> Karton #${escapeHtml(row.patientId)}</small></td>${financialValuesHtml(cells)}</tr>`;
  }).join("");
  const totals = financialCells(financialTotals(rows));
  footer.innerHTML = `<tr><td>UKUPNO</td>${financialValuesHtml(totals)}</tr>`;
  setFinancialExport({
    title: "Finansijski izveštaj",
    filters: ["Svi periodi", `Pacijent — ${search || "Svi"}`,
      `Dugovanje — ${debtLabel}`, `Broj pacijenata — ${rows.length}`],
    headers: financialHeaders,
    rows: [...exportRows, ["UKUPNO", ...totals]]
  });
}

async function loadFinancialReport() {
  const request = ++financialRequest;
  const table = document.getElementById("payment-table");
  setFinancialPatients(null);
  setFinancialExport(null);
  document.getElementById("financial-count").textContent = "";
  document.getElementById("financial-totals").replaceChildren();
  const cards = ["total-revenue", "total-debt", "paid-percentage"];
  cards.forEach(id => { document.getElementById(id).textContent = "—"; });
  table.innerHTML = '<tr><td colspan="6" class="empty-row">Učitavanje...</td></tr>';
  loadFinancialKpis();
  const report = await getReport("financial");
  if (request !== financialRequest) return;
  if (!Array.isArray(report?.patients) || report.patients.some(row =>
    !Number.isFinite(row.priceRsd) || !Number.isFinite(row.paidRsd))) {
    cards.forEach(id => { document.getElementById(id).textContent = "Nedostupno"; });
    table.innerHTML = '<tr><td colspan="6" class="empty-row" role="alert">Finansijski izveštaj nije učitan. Proverite vezu i kurseve valuta. <button type="button" class="secondary-btn" data-retry-financial-report>Pokušaj ponovo</button></td></tr>';
    table.querySelector('[data-retry-financial-report]').onclick = loadFinancialReport;
    return;
  }
  document.getElementById("total-revenue").textContent = formatCurrencyAmounts(report.revenueByCurrency);
  document.getElementById("total-debt").textContent = formatCurrencyAmounts(report.debtByCurrency);
  document.getElementById("paid-percentage").textContent = report.paymentPercentage + "%";
  setFinancialPatients(report.patients);
}

async function loadPatientsReport() {
  delete reportExports["patients-report"];
  const report = await getReport("patients");
  const table = document.getElementById("patients-table");
  for (const [id, key] of [["total-patients","total"], ["regular-patients","regular"], ["new-patients","new"]]) {
    document.getElementById(id).textContent = report?.[key] ?? "Nedostupno";
  }
  if (!report?.patients) {
    table.innerHTML = '<tr><td colspan="5">Izveštaj nije učitan.</td></tr>';
    return;
  }
  const rows = report.patients.map(p => [
    `${p.patient} (#${p.id})`, p.visits, formatDate(p.last_visit),
    !p.visits ? "Bez poseta" : Object.keys(p.debt).length ? "Dugovanje" : "Plaćeno", formatCurrencyAmounts(p.debt)
  ]);
  table.innerHTML = rows.length ? rows.map(row => "<tr>" + row.map(value => cell(value)).join("") + "</tr>").join("") :
    '<tr><td colspan="5">Nema podataka za prikaz.</td></tr>';
  reportExports["patients-report"] = { title: "Izveštaj o pacijentima", headers: ["Pacijent i karton", "Broj poseta", "Poslednja poseta", "Status", "Dugovanje"], rows };
}

async function loadDoctorsReport() {
  const apiReport = await getReport("doctors");
  const localRows = Object.values(cachedRecords.reduce((acc, record) => {
    const doctor = record.doctor || "-";
    if (!acc[doctor]) acc[doctor] = { doctor, visits: 0, patients: new Set() };
    acc[doctor].visits += 1;
    if (record.patient) acc[doctor].patients.add(record.patient);
    return acc;
  }, {})).map(row => ({
    doctor: row.doctor,
    visits: row.visits,
    patients: row.patients.size,
    percentage: cachedRecords.length ? (row.visits / cachedRecords.length) * 100 : 0
  }));

  const rows = (apiReport || localRows).map(row => {
    const local = localRows.find(item => item.doctor === row.doctor);
    return {
      doctor: row.doctor,
      visits: Number(row.visits || local?.visits || 0),
      patients: Number(row.patients ?? row.patientCount ?? row.patient_count ?? local?.patients ?? 0),
      percentage: Number(row.percentage ?? local?.percentage ?? 0)
    };
  });

  document.getElementById("doctors-table").innerHTML = rows.length ? rows.map(row => `
    <tr><td>${escapeHtml(row.doctor)}</td><td>${row.visits}</td><td>${row.patients}</td><td>${Number(row.percentage || 0).toFixed(1)}%</td></tr>
  `).join("") : `<tr><td colspan="4" class="empty-row">Nema podataka za prikaz.</td></tr>`;

  reportExports["doctors-report"] = {
    title: "Izveštaj o doktorima",
    headers: ["Doktor", "Broj pregleda", "Broj pacijenata", "Procenat ukupnog rada"],
    rows: rows.length ? rows.map(row => [
      row.doctor,
      row.visits,
      row.patients,
      `${Number(row.percentage || 0).toFixed(1)}%`
    ]) : [["Nema podataka", "-", "-", "-"]]
  };
  await loadDoctorAdmin();
}

function doctorAdminElements() {
  return {
    form: document.getElementById("doctor-admin-form"),
    id: document.getElementById("doctor-id"),
    name: document.getElementById("doctor-name"),
    specialization: document.getElementById("doctor-specialization"),
    license: document.getElementById("doctor-license"),
    email: document.getElementById("doctor-email"),
    phone: document.getElementById("doctor-phone"),
    googleColorId: document.getElementById("doctor-google-color-id"),
    calendarColor: document.getElementById("doctor-calendar-color"),
    calendarColorPicker: document.getElementById("doctor-calendar-color-picker"),
    calendarTextColor: document.getElementById("doctor-calendar-text-color"),
    calendarTextColorPicker: document.getElementById("doctor-calendar-text-color-picker"),
    googleColorSwatches: document.getElementById("doctor-google-color-swatches"),
    googleColorStatus: document.getElementById("doctor-google-color-status"),
    colorPreview: document.getElementById("doctor-color-preview"),
    active: document.getElementById("doctor-active"),
    reset: document.getElementById("doctor-reset"),
    message: document.getElementById("doctor-admin-message"),
    table: document.getElementById("doctor-admin-table")
  };
}

function showDoctorAdminMessage(message, isError = false) {
  const elements = doctorAdminElements();
  if (!elements.message) return;
  elements.message.textContent = message || "";
  elements.message.classList.toggle("error", Boolean(isError));
}

function normalizeDoctorHexColor(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const withHash = raw.startsWith("#") ? raw : `#${raw}`;
  return /^#[0-9a-fA-F]{6}$/.test(withHash) ? withHash.toLowerCase() : raw;
}

function isValidDoctorHexColor(value) {
  return /^#[0-9a-fA-F]{6}$/.test(String(value || "").trim());
}

function setDoctorColorValues({ background, foreground, googleColorId } = {}) {
  const elements = doctorAdminElements();
  const bg = normalizeDoctorHexColor(background || elements.calendarColor?.value || "#1891f0");
  const fg = normalizeDoctorHexColor(foreground || elements.calendarTextColor?.value || "#ffffff");
  if (elements.calendarColor) elements.calendarColor.value = bg;
  if (elements.calendarColorPicker && isValidDoctorHexColor(bg)) elements.calendarColorPicker.value = bg;
  if (elements.calendarTextColor) elements.calendarTextColor.value = fg;
  if (elements.calendarTextColorPicker && isValidDoctorHexColor(fg)) elements.calendarTextColorPicker.value = fg;
  if (googleColorId !== undefined && elements.googleColorId) elements.googleColorId.value = googleColorId || "";
  updateDoctorColorPreview();
  renderDoctorGoogleColorSwatches();
}

function updateDoctorColorPreview() {
  const elements = doctorAdminElements();
  if (!elements.colorPreview) return;
  const bg = normalizeDoctorHexColor(elements.calendarColor?.value || "#1891f0");
  const fg = normalizeDoctorHexColor(elements.calendarTextColor?.value || "#ffffff");
  elements.colorPreview.style.background = isValidDoctorHexColor(bg) ? bg : "#f8fafc";
  elements.colorPreview.style.color = isValidDoctorHexColor(fg) ? fg : "#0f172a";
  elements.colorPreview.textContent = isValidDoctorHexColor(bg) && isValidDoctorHexColor(fg)
    ? "Primer termina"
    : "HEX nije validan";
}

function renderDoctorGoogleColorSwatches() {
  const elements = doctorAdminElements();
  if (!elements.googleColorSwatches) return;
  if (!doctorGoogleColors.length) {
    elements.googleColorSwatches.innerHTML = "";
    return;
  }
  const selectedId = String(elements.googleColorId?.value || "");
  elements.googleColorSwatches.innerHTML = doctorGoogleColors.map(color => `
    <button
      class="doctor-google-color-swatch ${String(color.colorId) === selectedId ? "active" : ""}"
      type="button"
      title="Google color ID ${escapeHtml(color.colorId)}"
      data-google-color-id="${escapeHtml(color.colorId)}"
      data-background="${escapeHtml(color.background)}"
      data-foreground="${escapeHtml(color.foreground || "#1d1d1d")}"
      style="background:${escapeHtml(color.background)}; color:${escapeHtml(color.foreground || "#1d1d1d")};"
    >${escapeHtml(color.colorId)}</button>
  `).join("");
}

async function loadDoctorGoogleColors() {
  const elements = doctorAdminElements();
  if (!elements.googleColorSwatches || !window.DrRosaApi?.getGoogleCalendarColors) return;
  if (elements.googleColorSwatches.dataset.loaded === "1") return;
  elements.googleColorSwatches.dataset.loaded = "1";
  if (elements.googleColorStatus) elements.googleColorStatus.textContent = "Ucitavam Google boje...";
  try {
    const result = await window.DrRosaApi.getGoogleCalendarColors();
    doctorGoogleColors = Array.isArray(result.eventColors) ? result.eventColors : [];
    renderDoctorGoogleColorSwatches();
    if (elements.googleColorStatus) {
      elements.googleColorStatus.textContent = doctorGoogleColors.length
        ? "Klik na boju popunjava Google ID i HEX vrednosti."
        : "Google boje nisu vracene. Unesite HEX rucno.";
    }
  } catch (error) {
    doctorGoogleColors = [];
    renderDoctorGoogleColorSwatches();
    if (elements.googleColorStatus) {
      elements.googleColorStatus.textContent = error.message || "Google boje nisu dostupne. Unesite HEX rucno.";
    }
  }
}

function resetDoctorForm() {
  const elements = doctorAdminElements();
  if (!elements.form) return;
  elements.id.value = "";
  elements.name.value = "";
  elements.specialization.value = "";
  elements.license.value = "";
  elements.email.value = "";
  elements.phone.value = "";
  elements.googleColorId.value = "";
  setDoctorColorValues({ background: "#1891f0", foreground: "#ffffff", googleColorId: "" });
  elements.active.checked = true;
  showDoctorAdminMessage("");
}

function fillDoctorForm(doctor) {
  const elements = doctorAdminElements();
  elements.id.value = doctor.id;
  elements.name.value = doctor.name || "";
  elements.specialization.value = doctor.specialization || "";
  elements.license.value = doctor.licenseNumber || doctor.license_number || "";
  elements.email.value = doctor.email || "";
  elements.phone.value = doctor.phone || "";
  setDoctorColorValues({
    background: doctor.calendarColor || doctor.calendar_color || "#1891f0",
    foreground: doctor.calendarTextColor || doctor.calendar_text_color || "#ffffff",
    googleColorId: doctor.googleColorId || doctor.google_color_id || ""
  });
  elements.active.checked = doctor.isActive !== false;
  showDoctorAdminMessage("Izmena postojeceg doktora.");
}

function readDoctorForm() {
  const elements = doctorAdminElements();
  return {
    name: elements.name.value.trim(),
    specialization: elements.specialization.value.trim() || null,
    licenseNumber: elements.license.value.trim() || null,
    email: elements.email.value.trim() || null,
    phone: elements.phone.value.trim() || null,
    googleColorId: elements.googleColorId.value.trim() || null,
    calendarColor: normalizeDoctorHexColor(elements.calendarColor.value) || null,
    calendarTextColor: normalizeDoctorHexColor(elements.calendarTextColor.value) || null,
    isActive: elements.active.checked
  };
}

function doctorPayloadFromExisting(doctor, overrides = {}) {
  return {
    name: doctor.name || "",
    specialization: doctor.specialization || null,
    licenseNumber: doctor.licenseNumber || doctor.license_number || null,
    email: doctor.email || null,
    phone: doctor.phone || null,
    googleColorId: doctor.googleColorId || doctor.google_color_id || null,
    calendarColor: doctor.calendarColor || doctor.calendar_color || null,
    calendarTextColor: doctor.calendarTextColor || doctor.calendar_text_color || null,
    isActive: doctor.isActive !== false,
    ...overrides
  };
}

function renderDoctorAdminTable() {
  const elements = doctorAdminElements();
  if (!elements.table) return;
  const rows = [...doctorAdminItems].sort((a, b) => Number(a.isActive === false) - Number(b.isActive === false) || a.name.localeCompare(b.name));
  elements.table.innerHTML = rows.length ? rows.map(doctor => {
    const isInactive = doctor.isActive === false;
    return `
    <tr class="doctor-admin-row ${isInactive ? "is-inactive" : ""}">
      <td data-label="Doktor">
        <div class="doctor-admin-name-cell">
          <strong>${escapeHtml(doctor.name)}</strong>
          <span class="doctor-status-pill ${isInactive ? "inactive" : "active"}">${isInactive ? "Neaktivan" : "Aktivan"}</span>
        </div>
      </td>
      <td data-label="Specijalizacija">${escapeHtml(doctor.specialization || "-")}</td>
      <td data-label="Licenca">${escapeHtml(doctor.licenseNumber || "-")}</td>
      <td data-label="Kontakt">
        <div class="doctor-admin-contact">
          <span>${escapeHtml(doctor.email || "-")}</span>
          <span>${escapeHtml(doctor.phone || "-")}</span>
        </div>
      </td>
      <td data-label="Boja">
        <div class="doctor-admin-color-cell">
          <span class="doctor-color-swatch" style="background:${escapeHtml(doctor.calendarColor || "#1891f0")}; color:${escapeHtml(doctor.calendarTextColor || "#ffffff")};">Aa</span>
          <span class="doctor-color-meta">
            <span>Google ID: ${escapeHtml(doctor.googleColorId || "-")}</span>
            <span>${escapeHtml(doctor.calendarColor || "-")} / ${escapeHtml(doctor.calendarTextColor || "-")}</span>
          </span>
        </div>
      </td>
      <td data-label="Akcije">
        <div class="doctor-admin-actions">
          <button class="secondary-btn edit-doctor-btn" type="button" data-doctor-id="${doctor.id}">Uredi</button>
          ${isInactive
      ? `<button class="primary-btn activate-doctor-btn" type="button" data-doctor-id="${doctor.id}">Aktiviraj</button>`
      : `<button class="danger-btn deactivate-doctor-btn" type="button" data-doctor-id="${doctor.id}">Deaktiviraj</button>`}
        </div>
      </td>
    </tr>
  `;
  }).join("") : `<tr><td colspan="6" class="empty-row">Nema doktora za prikaz.</td></tr>`;
}

async function loadDoctorAdmin() {
  if (!window.DrRosaApi?.getDirectorDoctors) return;
  try {
    doctorAdminItems = await window.DrRosaApi.getDirectorDoctors();
    renderDoctorAdminTable();
  } catch (error) {
    showDoctorAdminMessage(error.message || "Doktori nisu ucitani.", true);
  }
}

async function refreshDoctorsAfterAdminChange(message) {
  if (message) showDoctorAdminMessage(message);
  await loadDoctorAdmin();
  await loadDoctorsReport();
}

async function saveDoctorAdmin(event) {
  event.preventDefault();
  const elements = doctorAdminElements();
  if (!window.DrRosaForms?.validateRequiredTextFields(elements.form)) return;
  const payload = readDoctorForm();
  if (!payload.name) {
    showDoctorAdminMessage("Ime doktora je obavezno.", true);
    elements.name.focus();
    return;
  }
  if (payload.calendarColor && !isValidDoctorHexColor(payload.calendarColor)) {
    showDoctorAdminMessage("Unesite boju u HEX formatu, npr. #dc2127.", true);
    elements.calendarColor.focus();
    return;
  }
  if (payload.calendarTextColor && !isValidDoctorHexColor(payload.calendarTextColor)) {
    showDoctorAdminMessage("Unesite boju teksta u HEX formatu, npr. #1d1d1d.", true);
    elements.calendarTextColor.focus();
    return;
  }
  try {
    if (elements.id.value) {
      await window.DrRosaApi.updateDoctor(elements.id.value, payload);
      resetDoctorForm();
      await refreshDoctorsAfterAdminChange("Doktor je sacuvan.");
    } else {
      await window.DrRosaApi.createDoctor(payload);
      resetDoctorForm();
      await refreshDoctorsAfterAdminChange("Doktor je dodat.");
    }
  } catch (error) {
    showDoctorAdminMessage(error.message || "Doktor nije sacuvan.", true);
  }
}

function initializeDoctorAdmin() {
  const elements = doctorAdminElements();
  if (!elements.form || elements.form.dataset.ready) return;
  elements.form.dataset.ready = "true";
  setDoctorColorValues({
    background: elements.calendarColor?.value || "#1891f0",
    foreground: elements.calendarTextColor?.value || "#ffffff",
    googleColorId: elements.googleColorId?.value || ""
  });
  loadDoctorGoogleColors();
  elements.calendarColor?.addEventListener("change", event => {
    const normalized = normalizeDoctorHexColor(event.target.value);
    event.target.value = normalized;
    if (elements.calendarColorPicker && isValidDoctorHexColor(normalized)) elements.calendarColorPicker.value = normalized;
    updateDoctorColorPreview();
  });
  elements.calendarColor?.addEventListener("input", updateDoctorColorPreview);
  elements.calendarTextColor?.addEventListener("change", event => {
    const normalized = normalizeDoctorHexColor(event.target.value);
    event.target.value = normalized;
    if (elements.calendarTextColorPicker && isValidDoctorHexColor(normalized)) elements.calendarTextColorPicker.value = normalized;
    updateDoctorColorPreview();
  });
  elements.calendarTextColor?.addEventListener("input", updateDoctorColorPreview);
  elements.calendarColorPicker?.addEventListener("input", event => {
    setDoctorColorValues({ background: event.target.value });
  });
  elements.calendarTextColorPicker?.addEventListener("input", event => {
    setDoctorColorValues({ foreground: event.target.value });
  });
  elements.googleColorId?.addEventListener("input", renderDoctorGoogleColorSwatches);
  elements.googleColorSwatches?.addEventListener("click", event => {
    const swatch = event.target.closest(".doctor-google-color-swatch");
    if (!swatch) return;
    setDoctorColorValues({
      background: swatch.dataset.background,
      foreground: swatch.dataset.foreground,
      googleColorId: swatch.dataset.googleColorId
    });
  });
  elements.form.addEventListener("submit", saveDoctorAdmin);
  elements.reset?.addEventListener("click", resetDoctorForm);
  elements.table?.addEventListener("click", async event => {
    const editButton = event.target.closest(".edit-doctor-btn");
    const deactivateButton = event.target.closest(".deactivate-doctor-btn");
    const activateButton = event.target.closest(".activate-doctor-btn");
    if (editButton) {
      const doctor = doctorAdminItems.find(item => String(item.id) === String(editButton.dataset.doctorId));
      if (doctor) fillDoctorForm(doctor);
      return;
    }
    if (activateButton) {
      const doctor = doctorAdminItems.find(item => String(item.id) === String(activateButton.dataset.doctorId));
      if (!doctor) return;
      activateButton.disabled = true;
      try {
        await window.DrRosaApi.updateDoctor(doctor.id, doctorPayloadFromExisting(doctor, { isActive: true }));
        resetDoctorForm();
        await refreshDoctorsAfterAdminChange("Doktor je aktiviran.");
      } catch (error) {
        showDoctorAdminMessage(error.message || "Doktor nije aktiviran.", true);
      } finally {
        activateButton.disabled = false;
      }
      return;
    }
    if (!deactivateButton) return;
    const doctor = doctorAdminItems.find(item => String(item.id) === String(deactivateButton.dataset.doctorId));
    if (!doctor || !confirm(`Deaktivirati doktora ${doctor.name}?`)) return;
    deactivateButton.disabled = true;
    try {
      const result = await window.DrRosaApi.deactivateDoctor(doctor.id);
      resetDoctorForm();
      await refreshDoctorsAfterAdminChange(result.message || "Doktor je deaktiviran.");
    } catch (error) {
      showDoctorAdminMessage(error.message || "Doktor nije deaktiviran.", true);
    } finally {
      deactivateButton.disabled = false;
    }
  });
}

async function loadProceduresReport() {
  const apiReport = await getReport("procedures");
  const exportButtons = document.querySelectorAll("#procedures-report .export-report-excel, #procedures-report .export-report-pdf");
  exportButtons.forEach(button => { button.disabled = !apiReport; });
  if (!apiReport) {
    reportExports["procedures-report"] = { title: "Postupci", headers: [], rows: [] };
    document.getElementById("procedures-table").innerHTML = '<tr><td colspan="5" class="empty-row" role="alert">Izve\u0161taj nije u\u010ditan. Proverite vezu i kurseve valuta.</td></tr>';
    return;
  }
  const rows = apiReport;

  document.getElementById("procedures-table").innerHTML = rows.length ? rows.map(row => `
    <tr><td>${escapeHtml(row.procedure)}</td><td>${escapeHtml(row.activity || procedureCatalog.findActivityForProcedure(row.procedure) || "-")}</td><td>${row.count}</td><td>${Number(row.percentage || 0).toFixed(1)}%</td><td>${Number(row.avgCost || 0).toFixed(2)} RSD</td></tr>
  `).join("") : `<tr><td colspan="5" class="empty-row">Nema podataka za prikaz.</td></tr>`;

  reportExports["procedures-report"] = {
    title: "Izveštaj o postupcima",
    headers: ["Postupak", "Delatnost", "Broj izvrsenih", "Procenat", "Prosečna cena posete"],
    rows: rows.length ? rows.map(row => [
      row.procedure,
      row.activity || procedureCatalog.findActivityForProcedure(row.procedure) || "-",
      row.count,
      `${Number(row.percentage || 0).toFixed(1)}%`,
      `${Number(row.avgCost || 0).toFixed(2)} RSD`
    ]) : [["Nema podataka", "-", "-", "-", "-"]]
  };
}

function formatNumber(value) {
  return Number(value || 0).toLocaleString("sr-RS", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function cell(value) {
  return `<td>${escapeHtml(value ?? "")}</td>`;
}
function headerCell(value) {
  return `<th>${escapeHtml(value)}</th>`;
}

let monthlyReport = null;
let monthlyRequest = 0;
let loadingReportYear = null;
let selectedReportMonth = null;
let selectedReportYear = null;
let firstReportYear = null;
let reportClinicMonth = null;

function getExcelReportPeriod(clinicMonth) {
  const annual = activeExcelSheet === "Ukupno";
  const followsCalendar = selectedReportYear === null || (!annual && selectedReportMonth === null);
  const year = selectedReportYear ?? clinicMonth.slice(0, 4);
  const monthIndex = selectedReportMonth ?? (Number(clinicMonth.slice(5, 7)) - 1);
  const label = annual ? `Cela godina · ${year}` : `${MONTHS[monthIndex]} ${year}.`;
  return { annual, year, monthIndex, label, followsCalendar };
}

function setExcelReportExport(data = null) {
  reportExports["excel-report"] = data;
  document.querySelectorAll("#excel-report .export-actions button").forEach(button => {
    button.disabled = !data?.rows.length;
  });
}

function reportDay(date) {
  return Number(date.slice(8, 10));
}

function pazariShiftIndex(shift) {
  const name = shift.trim().toLowerCase().replace(/\s+/g, " ");
  if (["prva smena", "prva", "i smena", "1. smena", "1 smena"].includes(name)) return 0;
  if (["druga smena", "druga", "ii smena", "2. smena", "2 smena"].includes(name)) return 1;
  return -1;
}

function buildPazariSheet(month) {
  const currencies = ["RSD", "EUR"];
  const days = new Map();
  const emptyRow = () => ({
    shifts: [0, 0, 0, 0], paid: new Map(), debt: new Map(), other: new Map(),
    paidRsd: 0, dateSources: new Set()
  });
  const total = emptyRow();
  function dayRow(date) {
    const day = reportDay(date);
    if (!days.has(day)) days.set(day, emptyRow());
    return days.get(day);
  }
  function addAmount(amounts, currency, value) {
    amounts.set(currency, (amounts.get(currency) || 0) + value);
  }

  for (const receipt of month.receipts) {
    const { date, shift, currency, amount, rsd, legacy } = receipt;
    const shiftName = shift || "Smena nepoznata";
    const shiftIndex = pazariShiftIndex(shiftName);
    const currencyIndex = currencies.indexOf(currency);
    const daily = dayRow(date);
    daily.dateSources.add(legacy ? "Datum posete" : "Datum uplate");
    for (const row of [daily, total]) {
      addAmount(row.paid, currency, amount);
      row.paidRsd += rsd;
      if (shiftIndex >= 0 && currencyIndex >= 0) {
        row.shifts[shiftIndex * currencies.length + currencyIndex] += amount;
      } else {
        const key = JSON.stringify([shiftName, currency]);
        if (!row.other.has(key)) row.other.set(key, { shift: shiftName, currency, amount: 0 });
        row.other.get(key).amount += amount;
      }
    }
  }
  for (const balance of month.balances) {
    const daily = dayRow(balance.date);
    daily.dateSources.add("Datum posete");
    addAmount(daily.debt, balance.currency, balance.amount);
    addAmount(total.debt, balance.currency, balance.amount);
  }
  const debtCurrencies = [...new Set([...currencies, ...total.debt.keys()])];
  const hasOther = total.other.size > 0;
  const headers = [
    "Dan", "I smena RSD", "I smena EUR", "II smena RSD", "II smena EUR",
    ...(hasOther ? ["Ostale uplate"] : []), ...debtCurrencies.map(currency => "Dug " + currency),
    "Naplaćeno RSD", "Naplaćeno EUR", "Protivvrednost naplate (RSD)", "Poreklo datuma"
  ];
  function toCells(label, row) {
    const otherPayments = [...row.other.values()].map(item => `${item.shift} · ${formatNumber(item.amount)} ${item.currency}`).join(" / ");
    return [
      label, ...row.shifts.map(formatNumber), ...(hasOther ? [otherPayments] : []),
      ...debtCurrencies.map(currency => formatNumber(row.debt.get(currency))),
      ...currencies.map(currency => formatNumber(row.paid.get(currency))),
      formatNumber(row.paidRsd), [...row.dateSources].sort().join(" / ")
    ];
  }
  const rows = [...days].sort(([a], [b]) => a - b).map(([day, row]) => toCells(day, row));
  total.paidRsd = month.received;
  if (rows.length) rows.push(toCells("Ukupno", total));
  return { headers, rows };
}

function renderExcelSheet({ annual, monthIndex, label }) {
  const report = monthlyReport.data;
  const month = report.months[monthIndex];
  const labels = ["Ukupno naplaćeno", "Vrednost usluga", "Preostali dug na " + formatDate(report.asOf), "Ručni izlazi"];
  const values = m => [m.received, m.work, m.debt, m.expense];
  const totals = annual
    ? report.months.reduce((sums, m) => values(m).map((value, i) => sums[i] + value), [0, 0, 0, 0])
    : values(month);
  document.getElementById("excel-report-summary").innerHTML = totals.map((value, i) =>
    `<article><span>${escapeHtml(labels[i])}</span><strong>${formatNumber(value)} RSD</strong></article>`).join("");
  document.getElementById("excel-debt-note").hidden = false;
  const pazari = activeExcelSheet === "PAZARI";
  let headers, rows;
  if (pazari) {
    ({ headers, rows } = buildPazariSheet(month));
  } else if (annual) {
    headers = ["Mesec", ...labels.map(text => text + " (RSD)")];
    rows = report.months.map((m, i) => [MONTHS[i], ...values(m).map(formatNumber)]);
    rows.push(["Ukupno", ...totals.map(formatNumber)]);
  } else if (activeExcelSheet === "Troskovi") {
    headers = ["Dan", "Ručni izlaz", "Valuta", "Iznos", "Protivvrednost RSD"];
    rows = month.expenses.map(r => [reportDay(r.date), r.label, r.currency, formatNumber(r.amount), formatNumber(r.rsd)]);
  } else {
    headers = ["Dan", "Postupak", "Broj", "Vrednost usluga RSD"];
    rows = month.services.filter(r => r.activity === activeExcelSheet).map(r => [reportDay(r.date), r.label, r.count, formatNumber(r.amount)]);
  }
  const title = `${excelSheetLabel(activeExcelSheet)} · ${label}`;
  const table = document.getElementById("excel-sheet-table");
  const body = rows.map((row, index) => {
    const className = pazari && index === rows.length - 1 ? ' class="excel-sum-row"' : "";
    return `<tr${className}>${row.map(cell).join("")}</tr>`;
  }).join("");
  table.innerHTML = `<caption>${escapeHtml(title)}</caption><thead><tr>${headers.map(headerCell).join("")}</tr></thead>
    <tbody>${body || `<tr><td colspan="${headers.length}">Nema podataka za prikaz.</td></tr>`}</tbody>`;
  setExcelReportExport({ title, headers, rows });
}

function excelSheetLabel(sheet) {
  return sheet === "Troskovi" ? "Troškovi" : sheet;
}

function renderExcelReportTabs(report) {
  const activities = new Set([...EXCEL_ACTIVITY_SHEETS, ...(report?.months.flatMap(m => m.services.map(r => r.activity)) ?? [])]);
  const sheets = ["PAZARI", ...activities, "Troskovi", "Ukupno"];
  if (!sheets.includes(activeExcelSheet)) activeExcelSheet = "PAZARI";
  const tabs = document.getElementById("excel-report-tabs");
  const buttons = [...tabs.querySelectorAll("[data-excel-sheet]")];
  if (buttons.length !== sheets.length || buttons.some((button, i) => button.dataset.excelSheet !== sheets[i])) {
    tabs.innerHTML = sheets.map(sheet =>
      `<button type="button" data-excel-sheet="${escapeAttribute(sheet)}">${escapeHtml(excelSheetLabel(sheet))}</button>`).join("");
  }
}

function renderExcelPeriodControl(period) {
  const monthSelect = document.getElementById("excel-month-select");
  const yearSelect = document.getElementById("excel-year-select");
  const currentYear = Number(reportClinicMonth.slice(0, 4));
  const lastYear = currentYear + 1;
  const firstYear = Math.max(1900, Math.min(firstReportYear ?? currentYear, currentYear, Number(period.year)));
  const optionSet = `${firstYear}-${lastYear}`;
  if (yearSelect.dataset.options !== optionSet) {
    yearSelect.innerHTML = Array.from({ length: lastYear - firstYear + 1 }, (_, i) => {
      const year = lastYear - i;
      return `<option value="${year}">${year}</option>`;
    }).join("");
    yearSelect.dataset.options = optionSet;
  }
  if (monthSelect.value !== String(period.monthIndex)) monthSelect.value = String(period.monthIndex);
  if (monthSelect.disabled !== period.annual) monthSelect.disabled = period.annual;
  if (yearSelect.value !== period.year) yearSelect.value = period.year;
  document.getElementById("excel-current-period").textContent = period.annual ? "Tekuća godina" : "Tekući mesec";
  document.querySelectorAll("#excel-report-tabs [data-excel-sheet]").forEach(button => {
    const active = button.dataset.excelSheet === activeExcelSheet;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  });
}

function initializeExcelReportControls() {
  const tabs = document.getElementById("excel-report-tabs");
  if (tabs.dataset.ready) return;
  tabs.dataset.ready = "true";
  const monthSelect = document.getElementById("excel-month-select");
  const yearSelect = document.getElementById("excel-year-select");
  monthSelect.innerHTML = MONTHS.map((month, i) => `<option value="${i}">${month}</option>`).join("");
  renderExcelReportTabs();
  tabs.addEventListener("click", event => {
    const button = event.target.closest("[data-excel-sheet]");
    if (!button) return;
    activeExcelSheet = button.dataset.excelSheet;
    loadExcelReport();
  });
  monthSelect.addEventListener("change", () => {
    selectedReportMonth = Number(monthSelect.value);
    selectedReportYear = yearSelect.value;
    loadExcelReport();
  });
  yearSelect.addEventListener("change", () => {
    selectedReportYear = yearSelect.value;
    loadExcelReport();
  });
  document.getElementById("excel-current-period").addEventListener("click", () => {
    selectedReportYear = null;
    if (activeExcelSheet !== "Ukupno") selectedReportMonth = null;
    loadExcelReport();
  });
  document.getElementById("excel-sheet-table").addEventListener("click", event => {
    if (event.target.closest("[data-retry-excel-report]")) loadExcelReport({ refresh: true });
  });
}

function refreshExcelReportPeriod() {
  if (document.hidden || !document.getElementById("excel-report").classList.contains("active")) return;
  const clinicMonth = todayIsoDate().slice(0, 7);
  if (reportClinicMonth !== clinicMonth && getExcelReportPeriod(clinicMonth).followsCalendar) loadExcelReport();
}

async function loadExcelReport({ refresh = false } = {}) {
  initializeExcelReportControls();
  const clinicMonth = todayIsoDate().slice(0, 7);
  const clinicMonthChanged = reportClinicMonth !== clinicMonth;
  reportClinicMonth = clinicMonth;
  const period = getExcelReportPeriod(reportClinicMonth);
  renderExcelPeriodControl(period);
  if (!refresh && loadingReportYear === period.year) return;
  if (!refresh && !(clinicMonthChanged && period.followsCalendar) && monthlyReport?.year === period.year) {
    renderExcelSheet(period);
    return;
  }
  const request = ++monthlyRequest;
  loadingReportYear = period.year;
  monthlyReport = null;
  setExcelReportExport();
  document.getElementById("excel-report-summary").replaceChildren();
  document.getElementById("excel-debt-note").hidden = true;
  const table = document.getElementById("excel-sheet-table");
  table.innerHTML = '<tbody><tr><td role="status">Učitavanje…</td></tr></tbody>';
  const data = await getReport("monthly?year=" + encodeURIComponent(period.year));
  if (request !== monthlyRequest) return;
  loadingReportYear = null;
  if (!Array.isArray(data?.months) || data.months.length !== 12) {
    table.innerHTML = '<tbody><tr><td><span role="status">Izveštaj nije učitan. Proverite vezu i kurseve valuta.</span> <button type="button" class="secondary-btn" data-retry-excel-report>Pokušaj ponovo</button></td></tr></tbody>';
    return;
  }
  monthlyReport = { year: period.year, data };
  firstReportYear = Number.isInteger(data.firstYear) ? data.firstYear : null;
  renderExcelReportTabs(data);
  const latestPeriod = getExcelReportPeriod(reportClinicMonth);
  renderExcelPeriodControl(latestPeriod);
  renderExcelSheet(latestPeriod);
}

function codebookFormElements() {
  return {
    form: document.getElementById("codebook-form"),
    id: document.getElementById("codebook-id"),
    type: document.getElementById("codebook-type"),
    value: document.getElementById("codebook-value"),
    label: document.getElementById("codebook-label"),
    group: document.getElementById("codebook-group"),
    price: document.getElementById("codebook-price"),
    priceCurrency: document.getElementById("codebook-price-currency"),
    sort: document.getElementById("codebook-sort"),
    active: document.getElementById("codebook-active"),
    message: document.getElementById("codebook-message"),
    table: document.getElementById("codebook-table"),
    reset: document.getElementById("codebook-reset"),
    grid: document.getElementById("codebook-grid"),
    title: document.getElementById("codebook-editor-title"),
    shiftFields: document.getElementById("shift-fields"),
    shiftTimeFrom: document.getElementById("shift-time-from"),
    shiftTimeTo: document.getElementById("shift-time-to"),
    shiftDays: Array.from(document.querySelectorAll('input[name="shift-days"]')),
    currencyFields: document.getElementById("currency-fields"),
    currencyRate: document.getElementById("currency-rate"),
    currencyRateDate: document.getElementById("currency-rate-date"),
    fetchCurrencyRate: document.getElementById("fetch-currency-rate"),
    paymentMethodFields: document.getElementById("payment-method-fields"),
    paymentMethodRevenue: document.getElementById("payment-method-revenue"),
    paymentMethodCashRegister: document.getElementById("payment-method-cash-register"),
    cashReportItemFields: document.getElementById("cash-report-item-fields"),
    cashReportLineType: document.getElementById("cash-report-line-type"),
    groupField: document.querySelector(".codebook-group-field"),
    priceField: document.querySelector(".codebook-price-field"),
    priceCurrencyField: document.querySelector(".codebook-price-currency-field"),
    valueField: document.getElementById("codebook-value-field"),
    detailHeader: document.getElementById("codebook-detail-header"),
    priceHeader: document.getElementById("codebook-price-header")
  };
}

function codebookItemsFor(type) {
  return codebookItems.filter(item => item.type === type);
}

function renderCodebookGrid() {
  const { grid } = codebookFormElements();
  if (!grid) return;
  grid.innerHTML = Object.entries(CODEBOOK_LABELS).map(([type, label]) => {
    const count = codebookItemsFor(type).length;
    return `
      <button class="report-card report-card-teal codebook-card" type="button" data-codebook-type="${type}">
        <span class="report-icon">${count}</span>
        <span class="report-title">${escapeHtml(label)}</span>
        <span class="report-description">${escapeHtml(CODEBOOK_DESCRIPTIONS[type] || "")}</span>
      </button>
    `;
  }).join("");
}

function openCodebookEditor(type) {
  activeCodebookType = type;
  const elements = codebookFormElements();
  elements.type.value = type;
  elements.title.textContent = CODEBOOK_LABELS[type] || "Šifarnik";
  document.querySelectorAll(".report-content").forEach(el => el.classList.remove("active"));
  document.getElementById("reports-grid").style.display = "none";
  document.getElementById("admin-codebook-editor").classList.add("active");
  resetCodebookForm();
  updateShiftFieldsVisibility();
  renderCodebooksAdmin();
  if (type === "currency") refreshCurrencyRatesIfNeeded();
}

function updateShiftFieldsVisibility() {
  const elements = codebookFormElements();
  const simpleTypes = ["activity", "currency", "visit_status", "payment_status", "shift", "payment_method", "cash_report_item"];
  const hideGroupField = simpleTypes.includes(activeCodebookType);
  const hidePriceField = simpleTypes.includes(activeCodebookType);
  const hideDetailColumn = ["activity", "visit_status", "payment_status"].includes(activeCodebookType);
  const showPriceColumn = activeCodebookType === "procedure";
  elements.shiftFields?.classList.toggle("active", activeCodebookType === "shift");
  elements.currencyFields?.classList.toggle("active", activeCodebookType === "currency");
  elements.paymentMethodFields?.classList.toggle("active", activeCodebookType === "payment_method");
  elements.cashReportItemFields?.classList.toggle("active", activeCodebookType === "cash_report_item");
  elements.groupField?.classList.toggle("hidden", hideGroupField);
  if (elements.group) elements.group.required = activeCodebookType === "procedure";
  elements.priceField?.classList.toggle("hidden", hidePriceField);
  elements.priceCurrencyField?.classList.toggle("hidden", hidePriceField);
  elements.valueField?.classList.toggle("hidden", activeCodebookType !== "currency");
  if (elements.priceHeader) {
    elements.priceHeader.hidden = !showPriceColumn;
  }
  if (elements.detailHeader) {
    elements.detailHeader.hidden = hideDetailColumn;
    elements.detailHeader.textContent = activeCodebookType === "procedure"
      ? "Delatnost"
      : activeCodebookType === "shift"
        ? "Radno vreme / dani"
        : activeCodebookType === "currency"
          ? "Kurs"
          : activeCodebookType === "payment_method"
            ? "Uloga"
            : activeCodebookType === "cash_report_item"
              ? "Tip"
              : "Detalji";
  }
}

function activeCurrencyOptions(selected = "RSD") {
  const currencies = codebookItems
    .filter(item => item.type === "currency" && item.isActive !== false)
    .map(item => item.value)
    .filter(Boolean);
  const values = Array.from(new Set(["RSD", ...currencies, selected || "RSD", "EUR"]));
  return values.map(value => `<option value="${escapeHtml(value)}"${value === selected ? " selected" : ""}>${escapeHtml(value)}</option>`).join("");
}

function slugifyCodebookValue(label) {
  return String(label || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "dj")
    .replace(/Đ/g, "Dj")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, 120);
}

function clearShiftFields() {
  const elements = codebookFormElements();
  elements.shiftTimeFrom.value = "";
  elements.shiftTimeTo.value = "";
  elements.shiftDays.forEach(day => {
    day.checked = false;
  });
  elements.currencyRate.value = "";
  elements.currencyRateDate.value = "";
  if (elements.paymentMethodRevenue) elements.paymentMethodRevenue.checked = true;
  if (elements.paymentMethodCashRegister) elements.paymentMethodCashRegister.checked = false;
  if (elements.cashReportLineType) elements.cashReportLineType.value = "outflow";
}

function setShiftFields(metadata = {}) {
  const elements = codebookFormElements();
  const selectedDays = new Set(Array.isArray(metadata.days) ? metadata.days : []);
  elements.shiftTimeFrom.value = metadata.timeFrom || "";
  elements.shiftTimeTo.value = metadata.timeTo || "";
  elements.shiftDays.forEach(day => {
    day.checked = selectedDays.has(day.value);
  });
  elements.currencyRate.value = metadata.exchangeRate || "";
  elements.currencyRateDate.value = metadata.rateDate || "";
  if (elements.paymentMethodRevenue) elements.paymentMethodRevenue.checked = metadata.countsAsRevenue !== false;
  if (elements.paymentMethodCashRegister) elements.paymentMethodCashRegister.checked = metadata.countsInCashRegister === true;
  if (elements.cashReportLineType) elements.cashReportLineType.value = metadata.lineType || "outflow";
}

function readShiftMetadata() {
  const elements = codebookFormElements();
  return {
    timeFrom: elements.shiftTimeFrom.value || null,
    timeTo: elements.shiftTimeTo.value || null,
    days: elements.shiftDays.filter(day => day.checked).map(day => day.value)
  };
}

function readCurrencyMetadata() {
  const elements = codebookFormElements();
  const pair = currencyRatePair(elements.value.value);
  return {
    exchangeRate: elements.currencyRate.value ? Number(elements.currencyRate.value) : null,
    rateDate: elements.currencyRateDate.value || null,
    rateBase: pair.base,
    rateCurrency: pair.currency,
    rateSource: elements.currencyRate.value ? "manual" : null,
    autoUpdatedAt: null
  };
}

function formatShiftMetadata(item) {
  const metadata = item.metadata || {};
  const time = metadata.timeFrom && metadata.timeTo ? `${metadata.timeFrom}-${metadata.timeTo}` : "-";
  const days = Array.isArray(metadata.days) && metadata.days.length
    ? metadata.days.map(day => WEEKDAY_LABELS[day] || day).join(", ")
    : "-";
  return `${time}; ${days}`;
}

function formatCurrencyMetadata(item) {
  const metadata = item.metadata || {};
  if (!metadata.exchangeRate) return "-";
  const date = metadata.rateDate ? ` (${metadata.rateDate})` : "";
  const source = metadata.rateSource ? `, ${metadata.rateSource}` : "";
  const pair = currencyRatePair(item.value);
  const base = metadata.rateBase || pair.base;
  const currency = metadata.rateCurrency || pair.currency;
  return `1 ${base} = ${metadata.exchangeRate} ${currency}${date}${source}`;
}

function formatPaymentMethodMetadata(item) {
  const metadata = item.metadata || {};
  const revenue = metadata.countsAsRevenue === false ? "ne ulazi u pazar" : "ulazi u pazar";
  const cash = metadata.countsInCashRegister === true ? "ulazi u kasu" : "ne ulazi u kasu";
  return `${revenue}; ${cash}`;
}

function formatCashReportItemMetadata(item) {
  const type = (item.metadata || {}).lineType || "outflow";
  if (type === "inflow") return "Ulaz u kasu";
  if (type === "info") return "Informativno";
  return "Izlaz iz kase";
}

function todayIsoDate() {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Belgrade' }).format(new Date());
}

function currencyRatePair(value) {
  const code = String(value || "").trim().toUpperCase();
  if (code === "RSD") {
    return { base: "RSD", currency: "RSD" };
  }
  return { base: code || "RSD", currency: "RSD" };
}

function isCurrencyRateFresh(item) {
  return (item.metadata || {}).autoUpdatedAt === todayIsoDate();
}

async function fetchCurrencyMetadata(currency) {
  const pair = currencyRatePair(currency);
  if (pair.base === pair.currency) {
    return {
      exchangeRate: 1,
      rateDate: todayIsoDate(),
      rateBase: pair.base,
      rateCurrency: pair.currency,
      rateSource: "local",
      autoUpdatedAt: todayIsoDate()
    };
  }
  const rate = await window.DrRosaApi.getExchangeRate(pair.currency, pair.base);
  return {
    exchangeRate: Number(rate.rate),
    rateDate: rate.date || todayIsoDate(),
    rateBase: rate.base || pair.base,
    rateCurrency: rate.currency || pair.currency,
    rateSource: rate.source || "Frankfurter",
    autoUpdatedAt: todayIsoDate()
  };
}

async function refreshCurrencyRatesIfNeeded() {
  const currencyItems = codebookItems.filter(item => item.type === "currency" && item.isActive !== false);
  const staleItems = currencyItems.filter(item => !isCurrencyRateFresh(item));
  if (!staleItems.length) return;

  showCodebookMessage("Osvezavam dnevne kurseve valuta...");
  let refreshed = 0;
  for (const item of staleItems) {
    try {
      const metadata = await fetchCurrencyMetadata(item.value);
      await window.DrRosaApi.updateCodebookItem(item.id, { ...item, metadata });
      item.metadata = metadata;
      refreshed += 1;
    } catch (error) {
      console.error("Currency auto refresh error:", error);
    }
  }
  if (refreshed) {
    codebookItems = await window.DrRosaApi.getAdminCodebooks();
    renderCodebooksAdmin();
    renderCodebookGrid();
    showCodebookMessage(`Dnevni kurs je osvezen za ${refreshed} valuta.`);
  } else {
    showCodebookMessage("Kursevi trenutno nisu mogli da se osveze automatski.", true);
  }
}

async function applyAutomaticCurrencyRate(payload) {
  if (payload.type !== "currency") return payload;
  try {
    return {
      ...payload,
      metadata: await fetchCurrencyMetadata(payload.value)
    };
  } catch (error) {
    showCodebookMessage(error.message || "Kurs nije povučen automatski. Pokušajte ponovo kasnije.", true);
    throw error;
  }
}

function showCodebookMessage(message, isError = false) {
  const elements = codebookFormElements();
  if (!elements.message) return;
  elements.message.textContent = message || "";
  elements.message.classList.toggle("error", Boolean(isError));
}

function resetCodebookForm() {
  const elements = codebookFormElements();
  elements.id.value = "";
  elements.type.value = activeCodebookType;
  elements.value.value = "";
  elements.value.disabled = false;
  elements.label.value = "";
  elements.group.value = "";
  elements.price.value = "0";
  if (elements.priceCurrency) elements.priceCurrency.innerHTML = activeCurrencyOptions("RSD");
  elements.sort.value = "0";
  elements.active.checked = true;
  clearShiftFields();
  updateShiftFieldsVisibility();
  showCodebookMessage("");
}

function fillCodebookForm(item) {
  const elements = codebookFormElements();
  activeCodebookType = item.type;
  elements.id.value = item.id;
  elements.type.value = item.type;
  elements.value.value = item.value;
  elements.value.disabled = true;
  elements.label.value = item.label;
  elements.group.value = item.groupName || "";
  elements.price.value = item.price || 0;
  if (elements.priceCurrency) elements.priceCurrency.innerHTML = activeCurrencyOptions(item.priceCurrency || "RSD");
  elements.sort.value = item.sortOrder || 0;
  elements.active.checked = item.isActive !== false;
  setShiftFields(item.metadata);
  updateShiftFieldsVisibility();
  if (item.type === "procedure" && item.groupName && elements.group.value !== item.groupName) {
    showCodebookMessage("Postupak ima staru ili neaktivnu delatnost. Odaberite validnu delatnost pre čuvanja.", true);
  } else {
    showCodebookMessage("Izmena postojece sifre.");
  }
}

function readCodebookForm() {
  const elements = codebookFormElements();
  const label = elements.label.value.trim();
  const existingValue = elements.value.value.trim();
  const groupName = elements.group.value.trim();
  return {
    type: elements.type.value,
    value: elements.id.value
      ? existingValue
      : activeCodebookType === "currency"
        ? existingValue.toUpperCase()
        : slugifyCodebookValue(label),
    label,
    groupName: groupName || null,
    price: Number(elements.price.value || 0),
    priceCurrency: elements.priceCurrency?.value || "RSD",
    sortOrder: Number(elements.sort.value || 0),
    isActive: elements.active.checked,
    metadata: activeCodebookType === "shift"
      ? readShiftMetadata()
      : activeCodebookType === "currency"
        ? readCurrencyMetadata()
        : activeCodebookType === "payment_method"
          ? readPaymentMethodMetadata()
          : activeCodebookType === "cash_report_item"
            ? readCashReportItemMetadata()
            : {}
  };
}

function renderCodebookGroups() {
  const elements = codebookFormElements();
  if (!elements.group) return;
  const activities = codebookItems
    .filter(item => item.type === "activity" && item.isActive !== false)
    .sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0) || (a.label || a.value).localeCompare(b.label || b.value));
  const currentValue = elements.group.value;
  elements.group.innerHTML = `<option value="">Odaberi delatnost</option>${activities
    .map(item => `<option value="${escapeAttribute(item.value)}">${escapeHtml(item.label || item.value)}</option>`)
    .join("")}`;
  if (currentValue && activities.some(item => item.value === currentValue)) {
    elements.group.value = currentValue;
  }
}

function renderCodebooksAdmin() {
  const elements = codebookFormElements();
  if (!elements.table) return;
  const selectedType = activeCodebookType;
  const rows = codebookItems
    .filter(item => item.type === selectedType)
    .sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0) || a.label.localeCompare(b.label));

  const hideDetailColumn = ["activity", "visit_status", "payment_status"].includes(selectedType);
  const showPriceColumn = selectedType === "procedure";
  const emptyColspan = 4 + (hideDetailColumn ? 0 : 1) + (showPriceColumn ? 1 : 0);
  elements.table.innerHTML = rows.length ? rows.map(item => `
    <tr>
      <td>${escapeHtml(item.value)}</td>
      <td>${escapeHtml(item.label)}</td>
      ${hideDetailColumn ? "" : `<td>${escapeHtml(item.type === "shift" ? formatShiftMetadata(item) : item.type === "currency" ? formatCurrencyMetadata(item) : item.type === "payment_method" ? formatPaymentMethodMetadata(item) : item.type === "cash_report_item" ? formatCashReportItemMetadata(item) : (item.groupName || "-"))}</td>`}
      ${showPriceColumn ? `<td>${Number(item.price || 0).toFixed(2)} ${escapeHtml(item.priceCurrency || "RSD")}</td>` : ""}
      <td>${item.isActive === false ? "Neaktivno" : "Aktivno"}</td>
      <td>
        <button class="secondary-btn edit-codebook-btn" type="button" data-codebook-id="${item.id}">Uredi</button>
        <button class="danger-btn delete-codebook-btn" type="button" data-codebook-id="${item.id}">Obriši</button>
      </td>
    </tr>
  `).join("") : `<tr><td colspan="${emptyColspan}" class="empty-row">Nema šifri za odabrani šifarnik.</td></tr>`;

  renderCodebookGroups();
}

async function loadCodebooksAdmin() {
  try {
    codebookItems = await window.DrRosaApi.getAdminCodebooks();
    window.DrRosaCurrencyUtils?.setCurrencies(codebookItems.filter(item => item.type === "currency"));
    renderCodebookGrid();
  } catch (error) {
    showCodebookMessage(error.message || "Šifarnici nisu učitani.", true);
  }
}

function initializeCodebookAdmin() {
  const elements = codebookFormElements();
  if (!elements.form || elements.form.dataset.ready) return;
  elements.form.dataset.ready = "true";

  elements.grid?.addEventListener("click", event => {
    const card = event.target.closest("[data-codebook-type]");
    if (!card) return;
    openCodebookEditor(card.dataset.codebookType);
  });

  elements.reset.addEventListener("click", resetCodebookForm);
  elements.fetchCurrencyRate?.addEventListener("click", async () => {
    const currency = elements.value.value.trim().toUpperCase();
    if (!currency) {
      showCodebookMessage("Unesite šifru valute pre povlacenja kursa.", true);
      return;
    }
    try {
      const metadata = await fetchCurrencyMetadata(currency);
      elements.currencyRate.value = metadata.exchangeRate;
      elements.currencyRateDate.value = metadata.rateDate;
      showCodebookMessage(`Kurs je povučen iz ${metadata.rateSource}.`);
    } catch (error) {
      showCodebookMessage(error.message || "Kurs nije povučen. Unesite ga ručno.", true);
    }
  });

  elements.form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!window.DrRosaForms?.validateRequiredTextFields(event.currentTarget)) return;
    let payload = readCodebookForm();
    if (!payload.value || !payload.label) {
      showCodebookMessage("Unesite šifru i naziv.", true);
      return;
    }
    if (payload.type === "procedure" && !payload.groupName) {
      showCodebookMessage("Odaberite delatnost za postupak.", true);
      elements.group.focus();
      return;
    }

    try {
      payload = await applyAutomaticCurrencyRate(payload);
      if (elements.id.value) {
        await window.DrRosaApi.updateCodebookItem(elements.id.value, payload);
        showCodebookMessage("Šifra je azurirana.");
      } else {
        await window.DrRosaApi.createCodebookItem(payload);
        showCodebookMessage("Šifra je dodata.");
      }
      codebookItems = await window.DrRosaApi.getAdminCodebooks();
      resetCodebookForm();
      renderCodebooksAdmin();
      renderCodebookGrid();
      await procedureCatalog.loadFromApi?.();
    } catch (error) {
      showCodebookMessage(error.message || "Šifra nije sačuvana.", true);
    }
  });

  elements.table.addEventListener("click", async (event) => {
    const editButton = event.target.closest(".edit-codebook-btn");
    const deleteButton = event.target.closest(".delete-codebook-btn");
    if (editButton) {
      const item = codebookItems.find(entry => String(entry.id) === String(editButton.dataset.codebookId));
      if (item) fillCodebookForm(item);
      return;
    }
    if (!deleteButton) return;
    if (!confirm("Da li ste sigurni da želite da obrišete ovu šifru?")) return;
    try {
      await window.DrRosaApi.deleteCodebookItem(deleteButton.dataset.codebookId);
      codebookItems = await window.DrRosaApi.getAdminCodebooks();
      resetCodebookForm();
      renderCodebooksAdmin();
      renderCodebookGrid();
      showCodebookMessage("Šifra je obrisana.");
    } catch (error) {
      showCodebookMessage(error.message || "Šifra nije obrisana.", true);
    }
  });
}

function showGoogleMessage(message, isError = false) {
  const element = document.getElementById("google-calendar-message");
  if (!element) return;
  element.textContent = message || "";
  element.className = `form-alert ${isError ? "alert-error" : "alert-success"}`;
}

function showPublicBookingMessage(text, isError = false) {
  const element = document.getElementById("public-booking-settings-message");
  if (!element) return;
  element.textContent = text || "";
  element.className = `form-alert ${isError ? "alert-error" : "alert-success"}`;
}

function readPaymentMethodMetadata() {
  const elements = codebookFormElements();
  return {
    countsAsRevenue: elements.paymentMethodRevenue?.checked !== false,
    countsInCashRegister: elements.paymentMethodCashRegister?.checked === true,
    cashFlow: "inflow"
  };
}

function readCashReportItemMetadata() {
  const elements = codebookFormElements();
  return {
    lineType: elements.cashReportLineType?.value || "outflow"
  };
}

async function loadPublicBookingSettings() {
  const checkbox = document.getElementById("public-booking-enabled");
  if (!checkbox) return;
  try {
    const settings = await window.DrRosaApi.getPublicBookingSettings();
    checkbox.checked = Boolean(settings.enabled);
    showPublicBookingMessage(settings.enabled ? "Onlajn zakazivanje je uključeno." : "Onlajn zakazivanje je isključeno.");
  } catch (error) {
    showPublicBookingMessage(error.message || "Podešavanja nisu učitana.", true);
  }
}

function initializePublicBookingSettings() {
  const checkbox = document.getElementById("public-booking-enabled");
  if (!checkbox) return;
  checkbox.addEventListener("change", async () => {
    checkbox.disabled = true;
    try {
      const settings = await window.DrRosaApi.updatePublicBookingSettings({ enabled: checkbox.checked });
      checkbox.checked = Boolean(settings.enabled);
      window.DrRosaApi.updatePublicBookingNavigation?.(settings.enabled);
      showPublicBookingMessage(settings.enabled ? "Onlajn zakazivanje je uključeno." : "Onlajn zakazivanje je isključeno.");
    } catch (error) {
      checkbox.checked = !checkbox.checked;
      showPublicBookingMessage(error.message || "Podesavanje nije sačuvano.", true);
    } finally {
      checkbox.disabled = false;
    }
  });
}

function normalizeGoogleAuthCode(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";

  const match = raw.match(/(?:^|[?&])code=([^&#\s]+)/i);
  if (match?.[1]) {
    try {
      return decodeURIComponent(match[1]);
    } catch {
      return match[1];
    }
  }

  return raw;
}

function googleOAuthAuthorizeUrl() {
  const clientId = document.getElementById("google-client-id")?.value.trim();
  const redirectUri = document.getElementById("google-redirect-uri")?.value.trim();
  if (!clientId || !redirectUri) return "";

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "https://www.googleapis.com/auth/calendar.events",
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true"
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

function renderGoogleSummary(settings) {
  const summary = document.getElementById("google-sync-summary");
  if (!summary) return;
  const watch = settings.googleWatch || {};
  const watchStatusLabel = {
    active: "Aktivan",
    inactive: "Neaktivan",
    expired: "Istekao",
    stopped: "Zaustavljen",
    error: "Greska"
  }[watch.status] || "Neaktivan";
  summary.innerHTML = `
    <div class="sync-pill"><strong>Status</strong><span>${settings.syncEnabled ? "Uključeno" : "Isključeno"}</span></div>
    <div class="sync-pill"><strong>Nalog</strong><span>${escapeHtml(settings.connectedEmail || "Nije povezan")}</span></div>
    <div class="sync-pill"><strong>Kalendar</strong><span>${escapeHtml(settings.calendarName || settings.calendarId || "-")}</span></div>
    <div class="sync-pill"><strong>OAuth</strong><span>${settings.oauthConnected ? "Povezan" : "Nije povezan"}</span></div>
    <div class="sync-pill"><strong>Auto sync</strong><span>${watchStatusLabel}</span></div>
    <div class="sync-pill"><strong>Watch vazi do</strong><span>${watch.expiresAt ? formatDate(watch.expiresAt) : "-"}</span></div>
    <div class="sync-pill"><strong>Poslednji Google signal</strong><span>${watch.lastWebhookAt ? formatDate(watch.lastWebhookAt) : "-"}</span></div>
    <div class="sync-pill"><strong>Red</strong><span>${Number(settings.pendingSyncItems || 0)} otvoreno</span></div>
    <div class="sync-pill"><strong>Poslednja sinhronizacija</strong><span>${settings.lastSyncAt ? formatDate(settings.lastSyncAt) : "-"}</span></div>
    <div class="sync-pill"><strong>Google pull</strong><span>${settings.lastGooglePullAt ? formatDate(settings.lastGooglePullAt) : "Nije pokrenut"}</span></div>
  `;
}

function setGoogleOAuthUi(settings, { reconnect = false } = {}) {
  googleOAuthReconnectMode = reconnect;
  const connected = Boolean(settings?.oauthConnected);
  const showCode = !connected || reconnect;
  const codeField = document.getElementById("google-oauth-code-field");
  const codeInput = document.getElementById("google-oauth-code");
  const openButton = document.getElementById("google-open-oauth");
  const connectButton = document.getElementById("google-connect-oauth");
  const verifyButton = document.getElementById("google-verify-oauth");

  if (codeField) codeField.hidden = !showCode;
  if (codeInput && !showCode) codeInput.value = "";
  if (openButton) openButton.hidden = !showCode;
  if (connectButton) connectButton.textContent = connected && !showCode ? "Ponovo poveži OAuth" : "Poveži OAuth kod";
  if (verifyButton) verifyButton.hidden = !connected;
}

async function loadGoogleCalendarSettings() {
  try {
    const settings = await window.DrRosaApi.getGoogleCalendarSettings();
    document.getElementById("google-connected-email").value = settings.connectedEmail || "";
    document.getElementById("google-calendar-id").value = settings.calendarId || "";
    document.getElementById("google-calendar-name").value = settings.calendarName || "";
    document.getElementById("google-client-id").value = settings.clientId || "";
    const secretInput = document.getElementById("google-client-secret");
    secretInput.value = "";
    secretInput.placeholder = settings.clientSecretConfigured ? "Secret je sacuvan. Unesite samo ako ga menjate." : "Google OAuth client secret";
    document.getElementById("google-redirect-uri").value = settings.redirectUri || `${window.location.origin}${window.location.pathname}`;
    document.getElementById("google-sync-enabled").checked = Boolean(settings.syncEnabled);
    document.getElementById("google-sync-direction").value = settings.syncDirection || "app_to_google";
    document.getElementById("google-reminder-minutes").value = String(settings.defaultReminderMinutes || 1440);
    renderGoogleSummary(settings);
    setGoogleOAuthUi(settings);
  } catch (error) {
    showGoogleMessage(error.message || "Google Calendar podešavanja nisu učitana.", true);
  }
}

function initializeGoogleCalendarSettings() {
  const form = document.getElementById("google-calendar-form");
  if (!form) return;
  form.addEventListener("submit", async event => {
    event.preventDefault();
    try {
      const directorPassword = requestDirectorPassword();
      if (!directorPassword) return;
      await window.DrRosaApi.updateGoogleCalendarSettings({
        connectedEmail: document.getElementById("google-connected-email").value,
        calendarId: document.getElementById("google-calendar-id").value,
        calendarName: document.getElementById("google-calendar-name").value,
        clientId: document.getElementById("google-client-id").value,
        clientSecret: document.getElementById("google-client-secret").value,
        redirectUri: document.getElementById("google-redirect-uri").value,
        syncEnabled: document.getElementById("google-sync-enabled").checked,
        syncDirection: document.getElementById("google-sync-direction").value,
        defaultReminderMinutes: Number(document.getElementById("google-reminder-minutes").value)
      }, directorPassword);
      showGoogleMessage("Google Calendar podešavanja su sačuvana.");
      await loadGoogleCalendarSettings();
    } catch (error) {
      showGoogleMessage(error.message || "Podešavanja nisu sačuvana.", true);
    }
  });

  document.getElementById("google-test-sync")?.addEventListener("click", async () => {
    try {
      const result = await window.DrRosaApi.testGoogleCalendarSync();
      showGoogleMessage(`Test sinhronizacije je završen. Obrađeno: ${result.processed || 0}.`);
      await loadGoogleCalendarSettings();
    } catch (error) {
      showGoogleMessage(error.message || "Test sinhronizacije nije uspeo.", true);
    }
  });

  document.getElementById("google-pull-changes")?.addEventListener("click", async () => {
    try {
      const result = await window.DrRosaApi.pullGoogleCalendarChanges({ reset: false, limit: 50, daysPast: 1, daysFuture: 14 });
      const skipped = Number(result.skippedTotal || 0)
        || Number(result.skippedExternal || 0)
        + Number(result.skippedMissingLocal || 0)
        + Number(result.skippedUnsupportedTime || 0)
        + Number(result.skippedConflicts || 0);
      const warnings = Number(result.warningTotal || result.importedWithWarning || 0);
      const conflictWarnings = Number(result.conflictWarningTotal || result.conflicts || 0);
      showGoogleMessage(
        `Preuzimanje iz Google-a je završeno. Pročitano: ${result.fetched || 0}, uvezeno: ${result.imported || 0}, ažurirano: ${result.updated || 0}, otkazano: ${result.cancelled || 0}, uvezeno/ažurirano sa upozorenjem: ${warnings}, konflikti rasporeda kao upozorenje: ${conflictWarnings}, preskočeno: ${skipped}.`
      );
      await loadGoogleCalendarSettings();
    } catch (error) {
      showGoogleMessage(error.message || "Google izmene nisu povučene.", true);
    }
  });

  document.getElementById("google-renew-watch")?.addEventListener("click", async () => {
    try {
      const result = await window.DrRosaApi.renewGoogleCalendarWatch();
      const expiresAt = result.expiresAt || result.settings?.googleWatch?.expiresAt;
      showGoogleMessage(`Google auto sync je obnovljen${expiresAt ? ` do ${formatDate(expiresAt)}` : ""}.`);
      await loadGoogleCalendarSettings();
    } catch (error) {
      showGoogleMessage(error.message || "Google auto sync nije obnovljen.", true);
    }
  });

  document.getElementById("google-stop-watch")?.addEventListener("click", async () => {
    try {
      await window.DrRosaApi.stopGoogleCalendarWatch();
      showGoogleMessage("Google auto sync je zaustavljen.");
      await loadGoogleCalendarSettings();
    } catch (error) {
      showGoogleMessage(error.message || "Google auto sync nije zaustavljen.", true);
    }
  });

  document.getElementById("google-open-oauth")?.addEventListener("click", () => {
    const authUrl = googleOAuthAuthorizeUrl();
    if (!authUrl) {
      showGoogleMessage("Prvo unesite OAuth Client ID i Redirect URI, pa sacuvajte podesavanja.", true);
      return;
    }
    window.open(authUrl, "_blank", "noopener,noreferrer");
    showGoogleMessage("Google autorizacija je otvorena. Posle odobrenja kopirajte vrednost parametra code iz callback URL-a.");
  });

  document.getElementById("google-verify-oauth")?.addEventListener("click", async () => {
    try {
      const result = await window.DrRosaApi.verifyGoogleCalendarOAuth();
      showGoogleMessage(`OAuth konekcija je ispravna. Kalendar: ${result.calendarName || result.calendarId || "Google Calendar"}.`);
      await loadGoogleCalendarSettings();
    } catch (error) {
      showGoogleMessage(error.message || "OAuth konekcija nije ispravna.", true);
    }
  });

  document.getElementById("google-connect-oauth")?.addEventListener("click", async () => {
    try {
      const settings = await window.DrRosaApi.getGoogleCalendarSettings();
      if (settings.oauthConnected && !googleOAuthReconnectMode) {
        setGoogleOAuthUi(settings, { reconnect: true });
        showGoogleMessage("Otvorite Google autorizaciju i unesite novi OAuth kod za ponovno povezivanje.");
        return;
      }
      const rawCode = document.getElementById("google-oauth-code").value;
      const code = normalizeGoogleAuthCode(rawCode);
      if (!code) {
        showGoogleMessage("Unesite OAuth kod.", true);
        return;
      }
      await window.DrRosaApi.exchangeGoogleCalendarCode(code);
      showGoogleMessage("Google OAuth je povezan. Token je sačuvan.");
      document.getElementById("google-oauth-code").value = "";
      await loadGoogleCalendarSettings();
    } catch (error) {
      showGoogleMessage(error.message || "OAuth povezivanje nije uspelo.", true);
    }
  });
}

function formatDateTime(dateString) {
  if (!dateString) return "-";
  return window.DrRosaDateUtils.formatDateTime(dateString);
}

function formatFileSize(bytes) {
  const value = Number(bytes || 0);
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

function showSystemMessage(id, message, isError = false) {
  const element = document.getElementById(id);
  if (!element) return;
  element.textContent = message || "";
  element.className = `form-alert ${isError ? "alert-error" : "alert-success"}`;
}

function requestDirectorPassword() {
  return window.prompt("Unesite direktor lozinku za potvrdu ove akcije.");
}

async function loadBackupSecurity() {
  await Promise.all([loadBackupsPanel(), loadSecurityPanel()]);
}

async function loadBackupsPanel() {
  try {
    const [status, backups] = await Promise.all([
      window.DrRosaApi.getBackupStatus(),
      window.DrRosaApi.getBackups()
    ]);
    document.getElementById("backup-last-status").textContent = status.lastBackup ? formatDateTime(status.lastBackup.createdAt) : "-";
    document.getElementById("backup-count-status").textContent = String(status.backupCount || backups.length || 0);
    const warning = document.getElementById("backup-warning");
    warning.textContent = status.warningMessage || "";
    warning.style.display = status.warning ? "block" : "none";
    const createButton = document.getElementById("create-backup-btn");
    if (createButton && status.mode === "supabase_postgres") {
      createButton.textContent = "Backup se radi u Supabase";
      createButton.disabled = true;
      createButton.title = status.message || "PostgreSQL backup se upravlja van aplikacije.";
    } else if (createButton) {
      createButton.textContent = "Napravi rezervnu kopiju sada";
      createButton.disabled = false;
      createButton.removeAttribute("title");
    }
    if (status.mode === "supabase_postgres") {
      document.getElementById("backup-table").innerHTML = `<tr><td colspan="5" class="empty-row">${escapeHtml(status.message || "PostgreSQL backup se upravlja van aplikacije.")}</td></tr>`;
      return;
    }
    document.getElementById("backup-table").innerHTML = backups.length ? backups.map(backup => `
      <tr>
        <td>${formatDateTime(backup.createdAt)}</td>
        <td>${escapeHtml(backup.backupType)}</td>
        <td>${formatFileSize(backup.fileSize)}</td>
        <td>${escapeHtml(backup.status)}</td>
        <td class="table-actions">
          <button class="secondary-btn" type="button" data-download-backup="${backup.id}" data-backup-filename="${escapeHtml(backup.filename)}">Preuzmi</button>
          <button class="secondary-btn" type="button" data-test-backup="${backup.id}">Test vraćanja</button>
          <button class="secondary-btn danger-btn" type="button" data-restore-backup="${backup.id}">Vrati</button>
        </td>
      </tr>
    `).join("") : `<tr><td colspan="5" class="empty-row">Nema rezervnih kopija.</td></tr>`;
  } catch (error) {
    showSystemMessage("backup-message", error.message || "Status rezervnih kopija nije učitan.", true);
  }
}

async function loadSecurityPanel() {
  try {
    const status = await window.DrRosaApi.getSecurityStatus();
    document.getElementById("security-session-status").textContent = `${status.accessTokenTtl} / ${status.refreshTokenDays}d`;
    document.getElementById("security-users-table").innerHTML = status.users.map(user => `
      <tr>
        <td>${escapeHtml(user.name)}<br><small>${escapeHtml(user.email)}</small></td>
        <td>${escapeHtml(user.role)}</td>
        <td>${escapeHtml((user.permissions || []).slice(0, 4).join(", ") || "-")}${(user.permissions || []).length > 4 ? `<br><small>+${(user.permissions || []).length - 4}</small>` : ""}</td>
        <td>${user.failedLoginAttempts}${user.lockedUntil ? `<br><small>Zaključan do ${formatDateTime(user.lockedUntil)}</small>` : ""}</td>
        <td>${user.twoFactorEnabled ? "Uključen" : "Isključen"}</td>
        <td class="table-actions">
          <button class="secondary-btn" type="button" data-unlock-user="${user.id}">Otključaj</button>
          <button class="secondary-btn" type="button" data-reset-user-password="${user.id}">Reset lozinke</button>
          <button class="secondary-btn" type="button" data-edit-user-permissions="${user.id}" data-permissions="${escapeHtml((user.permissions || []).join(","))}">Dozvole</button>
        </td>
      </tr>
    `).join("");
    document.getElementById("security-sessions-table").innerHTML = status.sessions?.length ? status.sessions.map(session => `
      <tr>
        <td>${escapeHtml(session.name || session.email || "-")}<br><small>${escapeHtml(session.userAgent || "-")}</small></td>
        <td>${escapeHtml(session.ipAddress || "-")}</td>
        <td>${formatDateTime(session.expiresAt)}</td>
        <td><button class="danger-btn" type="button" data-revoke-session="${session.id}">Opozovi</button></td>
      </tr>
    `).join("") : `<tr><td colspan="4" class="empty-row">Nema aktivnih sesija.</td></tr>`;
    document.getElementById("restore-test-table").innerHTML = status.restoreTests?.length ? status.restoreTests.map(test => `
      <tr>
        <td>${formatDateTime(test.checkedAt)}</td>
        <td>${escapeHtml(test.backupId || "-")}</td>
        <td>${escapeHtml(test.status)}</td>
        <td>${escapeHtml(test.message || "-")}</td>
      </tr>
    `).join("") : `<tr><td colspan="4" class="empty-row">Nema provera vraćanja rezervne kopije.</td></tr>`;
    document.getElementById("audit-log-table").innerHTML = status.auditLog.length ? status.auditLog.map(item => `
      <tr>
        <td>${formatDateTime(item.createdAt)}</td>
        <td>${escapeHtml(item.email || "-")}</td>
        <td>${escapeHtml(item.action)}</td>
        <td>${escapeHtml([item.entityType, item.entityId].filter(Boolean).join(" #") || "-")}</td>
        <td>${escapeHtml(item.ipAddress || "-")}</td>
      </tr>
    `).join("") : `<tr><td colspan="5" class="empty-row">Nema audit aktivnosti.</td></tr>`;
  } catch (error) {
    showSystemMessage("security-message", error.message || "Sigurnosni status nije učitan.", true);
  }
}

function initializeBackupSecurity() {
  document.getElementById("create-backup-btn")?.addEventListener("click", async event => {
    event.currentTarget.disabled = true;
    try {
      await window.DrRosaApi.createBackup();
      showSystemMessage("backup-message", "Rezervna kopija je napravljena.");
      await loadBackupsPanel();
    } catch (error) {
      showSystemMessage("backup-message", error.message || "Rezervna kopija nije napravljena.", true);
    } finally {
      event.currentTarget.disabled = false;
    }
  });

  document.getElementById("backup-table")?.addEventListener("click", async event => {
    const button = event.target.closest("[data-restore-backup]");
    const download = event.target.closest("[data-download-backup]");
    const test = event.target.closest("[data-test-backup]");
    if (download) {
      try {
        await downloadBackup(download.dataset.downloadBackup, download.dataset.backupFilename);
      } catch (error) {
        showSystemMessage("backup-message", error.message || "Rezervna kopija nije preuzeta.", true);
      }
      return;
    }
    if (test) {
      try {
        await window.DrRosaApi.testRestoreBackup(test.dataset.testBackup);
        showSystemMessage("backup-message", "Test vraćanja je završen.");
        await loadSecurityPanel();
      } catch (error) {
        showSystemMessage("backup-message", error.message || "Test vraćanja nije uspeo.", true);
      }
      return;
    }
    if (!button) return;
    const confirmation = window.prompt("Za vraćanje unesite tačno: VRATI BACKUP");
    if (confirmation !== "VRATI BACKUP") return;
    try {
      await window.DrRosaApi.restoreBackup(button.dataset.restoreBackup, confirmation);
      showSystemMessage("backup-message", "Rezervna kopija je vraćena. Osvežite aplikaciju pre nastavka rada.");
      await loadBackupsPanel();
    } catch (error) {
      showSystemMessage("backup-message", error.message || "Vraćanje nije uspelo.", true);
    }
  });

  document.getElementById("security-users-table")?.addEventListener("click", async event => {
    const unlock = event.target.closest("[data-unlock-user]");
    const reset = event.target.closest("[data-reset-user-password]");
    const permissions = event.target.closest("[data-edit-user-permissions]");
    try {
      if (unlock) {
        await window.DrRosaApi.unlockUser(unlock.dataset.unlockUser);
        showSystemMessage("security-message", "Nalog je otključan.");
      }
      if (reset) {
        const newPassword = window.prompt("Unesite novu lozinku, najmanje 12 karaktera.");
        if (!newPassword) return;
        const directorPassword = requestDirectorPassword();
        if (!directorPassword) return;
        await window.DrRosaApi.resetUserPassword(reset.dataset.resetUserPassword, newPassword, directorPassword);
        showSystemMessage("security-message", "Lozinka je resetovana.");
      }
      if (permissions) {
        const current = permissions.dataset.permissions || "";
        const raw = window.prompt("Dozvole odvojene zarezom (* za sve):", current);
        if (raw === null) return;
        const directorPassword = requestDirectorPassword();
        if (!directorPassword) return;
        await window.DrRosaApi.updateUserPermissions(
          permissions.dataset.editUserPermissions,
          raw.split(",").map(item => item.trim()).filter(Boolean),
          directorPassword
        );
        showSystemMessage("security-message", "Dozvole su sačuvane.");
      }
      await loadSecurityPanel();
    } catch (error) {
      showSystemMessage("security-message", error.message || "Akcija nije uspela.", true);
    }
  });

  document.getElementById("security-sessions-table")?.addEventListener("click", async event => {
    const revoke = event.target.closest("[data-revoke-session]");
    if (!revoke) return;
    try {
      await window.DrRosaApi.revokeSecuritySession(revoke.dataset.revokeSession);
      showSystemMessage("security-message", "Sesija je opozvana.");
      await loadSecurityPanel();
    } catch (error) {
      showSystemMessage("security-message", error.message || "Sesija nije opozvana.", true);
    }
  });

  document.getElementById("legal-export-btn")?.addEventListener("click", async () => {
    try {
      const directorPassword = requestDirectorPassword();
      if (!directorPassword) return;
      const payload = await window.DrRosaApi.getLegalExport(directorPassword);
      const counts = Object.entries(payload.meta?.counts || {});
      if (!payload.meta?.complete || !counts.length || counts.some(([key,n]) =>
        payload.meta.exported?.[key] !== n || payload[key]?.length !== n)) throw new Error("Pravni izvoz nije kompletan. Ponovite preuzimanje.");
      const blob = new Blob([JSON.stringify(payload)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `drrosa-legal-export-${todayIsoDate()}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      showSystemMessage("security-message", "Kompletan pravni izvoz je pripremljen za preuzimanje.");
    } catch (error) {
      showSystemMessage("security-message", error.message || "Pravno export nije napravljen.", true);
    }
  });

  document.getElementById("change-password-form")?.addEventListener("submit", async event => {
    event.preventDefault();
    try {
      await window.DrRosaApi.changePassword(
        document.getElementById("current-password").value,
        document.getElementById("new-password").value
      );
      event.currentTarget.reset();
      showSystemMessage("security-message", "Lozinka je promenjena. Prijavite se ponovo na drugim uređajima.");
    } catch (error) {
      showSystemMessage("security-message", error.message || "Lozinka nije promenjena.", true);
    }
  });

  document.getElementById("setup-2fa-btn")?.addEventListener("click", async () => {
    try {
      const setup = await window.DrRosaApi.setupTwoFactor();
      document.getElementById("two-factor-setup").hidden = false;
      document.getElementById("two-factor-secret").textContent = `Secret: ${setup.secret}`;
      showSystemMessage("security-message", "Unesite secret u autentifikator aplikaciju, pa potvrdite kod.");
    } catch (error) {
      showSystemMessage("security-message", error.message || "2FA setup nije uspeo.", true);
    }
  });

  document.getElementById("verify-2fa-btn")?.addEventListener("click", async () => {
    try {
      await window.DrRosaApi.verifyTwoFactor(document.getElementById("two-factor-verify-code").value);
      showSystemMessage("security-message", "2FA je uključen za direktora.");
      await loadSecurityPanel();
    } catch (error) {
      showSystemMessage("security-message", error.message || "2FA kod nije ispravan.", true);
    }
  });

  document.getElementById("disable-2fa-btn")?.addEventListener("click", async () => {
    const password = window.prompt("Unesite direktor lozinku za isključivanje 2FA.");
    if (!password) return;
    try {
      await window.DrRosaApi.disableTwoFactor(password);
      showSystemMessage("security-message", "2FA je isključen.");
      await loadSecurityPanel();
    } catch (error) {
      showSystemMessage("security-message", error.message || "2FA nije isključen.", true);
    }
  });
}

async function downloadBackup(backupId, filename) {
  const response = await fetch(`/api/director/backups/${backupId}/download`, {
    credentials: "include"
  });
  if (!response.ok) throw new Error("Rezervna kopija nije preuzeta.");
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename || "drrosa-backup.pg-managed";
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function dailyCashElements() {
  return {
    date: document.getElementById("daily-cash-date"),
    shift: document.getElementById("daily-cash-shift"),
    load: document.getElementById("daily-cash-load"),
    save: document.getElementById("daily-cash-save"),
    toggleManual: document.getElementById("daily-cash-toggle-manual"),
    manualPanel: document.getElementById("daily-cash-manual-panel"),
    message: document.getElementById("daily-cash-message"),
    cashIn: document.getElementById("daily-cash-in"),
    cashOut: document.getElementById("daily-cash-out"),
    remaining: document.getElementById("daily-cash-remaining"),
    autoTable: document.getElementById("daily-cash-auto-table"),
    linesTable: document.getElementById("daily-cash-lines-table"),
    debtsTable: document.getElementById("daily-cash-debts-table")
  };
}

function setDailyCashManualVisible(visible) {
  const { toggleManual, manualPanel } = dailyCashElements();
  if (!toggleManual || !manualPanel) return;
  manualPanel.hidden = !visible;
  toggleManual.setAttribute("aria-expanded", visible ? "true" : "false");
  toggleManual.textContent = visible ? "Sakrij ručne stavke" : "Prikaži ručne stavke";
  localStorage.setItem("drrosa-daily-cash-manual-visible", visible ? "1" : "0");
}

function showDailyCashMessage(message, isError = false) {
  const { message: element } = dailyCashElements();
  if (!element) return;
  element.textContent = message || "";
  element.classList.toggle("error", Boolean(isError));
}

function amountFor(amounts, currency) {
  return Number((amounts || {})[currency] || 0);
}

function formatDailyAmount(amount, currency) {
  return window.DrRosaCurrencyUtils
    ? window.DrRosaCurrencyUtils.formatMoney(amount, currency)
    : `${Number(amount || 0).toFixed(2)} ${currency}`;
}

async function populateDailyCashShiftOptions() {
  const { shift } = dailyCashElements();
  if (!shift || shift.dataset.ready) return;
  shift.dataset.ready = "true";
  try {
    const shifts = await window.DrRosaApi.getCodebooks("shift");
    shift.innerHTML = `<option value="">Sve smene</option><option value="Smena nepoznata">Smena nepoznata</option>${shifts.map(item => `<option value="${escapeHtml(item.value)}">${escapeHtml(item.label)}</option>`).join("")}`;
  } catch (error) {
    console.error("Daily cash shift load error:", error);
  }
}

function validateCashReport(report, date, shift) {
  const requiredTotals = ["cashIn", "nonCash", "unknownTender", "totalRevenue", "totalReceived", "manualInflow", "manualOutflow", "remaining"];
  if (!Number.isInteger(report?.id) || !Number.isInteger(report.revision) || report.revision < 0 ||
      report.reportDate !== date || report.shift !== shift || !Array.isArray(report.currencies) ||
      !Array.isArray(report.manualLines) || !Array.isArray(report.debts) ||
      !requiredTotals.every(key => report.totals?.[key] && typeof report.totals[key] === "object") ||
      !report.manualLines.every(line => line && typeof line.itemValue === "string" && line.amounts) ||
      !report.debts.every(debt => debt && debt.currency)) {
    throw new Error("Potvrda dnevne kase nije potpuna.");
  }
}

function cashContainsChanges(report, lines) {
  return lines.every(({ itemValue, amounts }) => {
    const saved = report.manualLines.find(line => line.itemValue === itemValue);
    return saved && Object.entries(amounts).every(([currency, value]) =>
      Object.hasOwn(saved.amounts, currency) && Number(saved.amounts[currency]) === value);
  });
}

function renderDailyCashReport(report) {
  const el = dailyCashElements();
  const currencies = report.currencies;
  const totals = report.totals;
  const summary = amounts => currencies.map(c => formatDailyAmount(amountFor(amounts, c), c)).join(" / ");
  el.cashIn.textContent = summary(totals.cashIn);
  el.cashOut.textContent = summary(totals.manualOutflow);
  el.remaining.textContent = summary(totals.remaining);
  el.save.disabled = report.status === "locked";
  const headers = (body, labels) => {
    body.closest("table").tHead.rows[0].innerHTML = labels.map(label => headerCell(label)).join("");
  };
  headers(el.linesTable, ["Stavka", ...currencies]);
  headers(el.autoTable, ["Stavka", ...currencies]);
  headers(el.debtsTable, ["Pacijent", "Postupak", ...currencies]);
  const currencyCells = amounts => currencies.map(c => amountFor(amounts, c).toFixed(2));
  const summaryRows = [
    ["Ukupno naplaćeno", ...currencyCells(totals.totalReceived)],
    ["Pazar prema šifarniku", ...currencyCells(totals.totalRevenue)],
    ["Bezgotovinske uplate", ...currencyCells(totals.nonCash)],
    ["Gotovina", ...currencyCells(totals.cashIn)],
    ["Nepoznat način", ...currencyCells(totals.unknownTender)],
    ...report.manualLines.filter(line => line.lineType !== "info").map(line => [line.itemLabel, ...currencyCells(line.amounts)]),
    ["Ručni ulazi", ...currencyCells(totals.manualInflow)],
    ["Ukupno izlazi", ...currencyCells(totals.manualOutflow)],
    ["Ostatak", ...currencyCells(totals.remaining)]
  ];
  const tableRows = rows => rows.map(row => "<tr>" + row.map(value => cell(value)).join("") + "</tr>").join("");
  el.autoTable.innerHTML = tableRows(summaryRows);
  el.linesTable.innerHTML = report.manualLines.map(line => `<tr data-item-value="${escapeAttribute(line.itemValue)}">${cell(line.itemLabel)}${currencies.map(c =>
    `<td><input class="daily-cash-line-amount" data-currency="${escapeAttribute(c)}" type="number" min="0" step="0.01" value="${amountFor(line.amounts,c) || ""}" ${el.save.disabled || !(c in line.amounts) ? "disabled" : ""}></td>`).join("")}</tr>`).join("");
  const debts = report.debts.map(d => [d.patient, d.procedure, ...currencies.map(c => c === d.currency ? Number(d.amount).toFixed(2) : "-")]);
  el.debtsTable.innerHTML = debts.length ? tableRows(debts) : `<tr><td colspan="${2+currencies.length}">Nema dugovanja za izabrani dan.</td></tr>`;
  reportExports["daily-cash-report"] = {
    title: `Dnevna kasa ${report.reportDate} ${report.shift}`,
    headers: ["Stavka", ...currencies],
    rows: [...summaryRows, ["DUŽNICI"], ["Pacijent", "Postupak", ...currencies], ...debts]
  };
  currentDailyCashReport = report;
  pendingCashSave = null;
  cashDirty = false;
  el.save.textContent = "Sačuvaj ručne stavke";
}

function clearCashReport() {
  cashRequest++;
  currentDailyCashReport = null;
  pendingCashSave = null;
  cashDirty = false;
  delete reportExports["daily-cash-report"];
  const el = dailyCashElements();
  el.save.disabled = true;
  for (const body of [el.autoTable, el.linesTable, el.debtsTable]) body.replaceChildren();
  for (const box of [el.cashIn, el.cashOut, el.remaining]) box.textContent = "—";
}

function canLeaveCash() {
  return !cashDirty || window.confirm("Ručne stavke nisu sačuvane. Odbaciti izmene?");
}

async function loadDailyCashReport() {
  if (!canLeaveCash()) return;
  clearCashReport();
  const sequence = cashRequest;
  const el = dailyCashElements();
  await populateDailyCashShiftOptions();
  if (sequence !== cashRequest) return;
  if (!el.date.value) el.date.value = todayIsoDate();
  showDailyCashMessage("Učitavam dnevnu kasu...");
  try {
    const report = await window.DrRosaApi.getDailyCashReport({ date: el.date.value, shift: el.shift.value });
    if (sequence !== cashRequest) return;
    validateCashReport(report, el.date.value, el.shift.value);
    renderDailyCashReport(report);
    showDailyCashMessage("");
  } catch (error) {
    if (sequence === cashRequest) showDailyCashMessage(error.message || "Dnevna kasa nije učitana.", true);
  }
}

function allowCashEdits(opened) {
  const el = dailyCashElements();
  el.save.textContent = "Sačuvaj ručne stavke";
  el.save.disabled = opened.status === "locked";
  for (const row of el.linesTable.rows) {
    const line = opened.manualLines.find(item => item.itemValue === row.dataset.itemValue);
    for (const input of row.querySelectorAll("input")) input.disabled = el.save.disabled || !(input.dataset.currency in line.amounts);
  }
}

async function verifyPendingCashSave() {
  const { opened, lines } = pendingCashSave;
  const sequence = ++cashRequest;
  const el = dailyCashElements();
  el.save.disabled = true;
  showDailyCashMessage("Proveravam sačuvane iznose...");
  try {
    const report = await window.DrRosaApi.getDailyCashReport({ date: opened.reportDate, shift: opened.shift });
    if (sequence !== cashRequest) return;
    validateCashReport(report, opened.reportDate, opened.shift);
    if (report.id !== opened.id || report.revision < opened.revision) throw new Error();
    if (report.revision > opened.revision && cashContainsChanges(report, lines)) {
      renderDailyCashReport(report);
      showDailyCashMessage("Provereno u bazi. Uneti iznosi su sačuvani.");
      return;
    }
    pendingCashSave = null;
    if (report.revision === opened.revision && report.status !== "locked") {
      allowCashEdits(opened);
      showDailyCashMessage("Upis nije potvrđen. Uneti iznosi su u obrascu. Možete ponovo sačuvati.", true);
    } else {
      el.save.textContent = "Sačuvaj ručne stavke";
      showDailyCashMessage("Kasa je u međuvremenu promenjena ili zaključana. Vaš unos je još prikazan. Učitajte kasu da pregledate stanje.", true);
    }
  } catch {
    if (sequence !== cashRequest) return;
    el.save.textContent = "Proveri upis";
    el.save.disabled = false;
    showDailyCashMessage("Ishod upisa je nepoznat. Unos je sačuvan u obrascu. Kad se veza vrati, izaberite „Proveri upis“.", true);
  }
}

async function saveDailyCashReport() {
  const el = dailyCashElements();
  const opened = currentDailyCashReport;
  if (!opened || el.save.disabled || opened.reportDate !== el.date.value || opened.shift !== el.shift.value) return;
  if (pendingCashSave) return verifyPendingCashSave();
  const lines = [];
  for (const row of el.linesTable.rows) {
    const original = opened.manualLines.find(line => line.itemValue === row.dataset.itemValue);
    const amounts = {};
    for (const input of row.querySelectorAll("input")) {
      if (!input.reportValidity()) return;
      const currency = input.dataset.currency;
      const amount = Number(input.value || 0);
      if (amount !== amountFor(original.amounts, currency)) amounts[currency] = amount;
    }
    if (Object.keys(amounts).length) lines.push({ itemValue: original.itemValue, amounts });
  }
  if (!lines.length) { cashDirty = false; return; }
  const sequence = ++cashRequest;
  el.save.disabled = true;
  for (const input of el.linesTable.querySelectorAll("input")) input.disabled = true;
  try {
    const report = await window.DrRosaApi.saveDailyCashReport({
      reportId: opened.id, revision: opened.revision, date: opened.reportDate, shift: opened.shift, lines
    });
    if (sequence !== cashRequest) return;
    validateCashReport(report, opened.reportDate, opened.shift);
    if (report.id !== opened.id || report.revision <= opened.revision || !cashContainsChanges(report, lines)) {
      throw new Error("Ishod upisa nije potvrđen.");
    }
    renderDailyCashReport(report);
    showDailyCashMessage("Dnevna kasa je sačuvana.");
  } catch (error) {
    if (sequence !== cashRequest) return;
    if (!error.status || error.status >= 500 || error.status === 408 || error.status === 409) {
      pendingCashSave = { opened, lines };
      return verifyPendingCashSave();
    }
    allowCashEdits(opened);
    showDailyCashMessage(error.message || "Dnevna kasa nije sačuvana.", true);
  }
}

function initializeDailyCashReport() {
  const elements = dailyCashElements();
  if (!elements.load || elements.load.dataset.ready) return;
  elements.load.dataset.ready = "true";
  if (elements.date && !elements.date.value) elements.date.value = todayIsoDate();
  setDailyCashManualVisible(localStorage.getItem("drrosa-daily-cash-manual-visible") === "1");
  elements.save.disabled = true;
  window.addEventListener("beforeunload", event => {
    if (cashDirty) { event.preventDefault(); event.returnValue = ""; }
  });
  elements.linesTable.addEventListener("input", () => { cashDirty = true; });
  for (const control of [elements.date, elements.shift]) control.addEventListener("change", () => {
    if (currentDailyCashReport?.reportDate === elements.date.value && currentDailyCashReport.shift === elements.shift.value) return;
    if (currentDailyCashReport && !canLeaveCash()) {
      elements.date.value = currentDailyCashReport.reportDate;
      elements.shift.value = currentDailyCashReport.shift;
      return;
    }
    clearCashReport();
    showDailyCashMessage("Učitajte kasu za izabrani dan i smenu.");
  });
  elements.load.addEventListener("click", loadDailyCashReport);
  elements.save?.addEventListener("click", saveDailyCashReport);
  elements.toggleManual?.addEventListener("click", () => {
    setDailyCashManualVisible(elements.manualPanel?.hidden !== false);
  });
}

(async function init() {
  if (!await checkDirectorAccess()) return;
  await procedureCatalog.loadFromApi?.();
  initializeReports();
  initializeReportNavigation();
  initializeExportActions();
  setFinancialPatients = initializeFinancialFilters();
  loadFinancialKpis();
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) loadFinancialKpis();
    refreshExcelReportPeriod();
  });
  setInterval(() => {
    if (!document.hidden && summaryDay !== todayIsoDate()) loadFinancialKpis();
    refreshExcelReportPeriod();
  }, 60000);
  initializeDoctorAdmin();
  initializeCodebookAdmin();
  initializeDailyCashReport();
  initializePublicBookingSettings();
  initializeGoogleCalendarSettings();
  initializeBackupSecurity();
  try {
    const [records, patients, doctors, appointments] = await Promise.all([
      window.DrRosaApi.getRecords(),
      window.DrRosaApi.getPatients ? window.DrRosaApi.getPatients().catch(() => []) : [],
      window.DrRosaApi.getDirectorDoctors ? window.DrRosaApi.getDirectorDoctors().catch(() => []) : [],
      window.DrRosaApi.getAppointments ? window.DrRosaApi.getAppointments().catch(() => []) : []
    ]);
    cachedRecords = records;
    renderDirectorKpis({ records, patients, doctors, appointments });
  } catch (error) {
    console.error("Director records load error:", error);
    cachedRecords = [];
    renderDirectorKpis();
  }
})();
