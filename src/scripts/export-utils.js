(function () {
  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function safeFileName(value) {
    return String(value || "export")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "export";
  }

  function buildTable(headers, rows) {
    return `
      <table>
        <thead>
          <tr>${headers.map(header => `<th>${escapeHtml(header)}</th>`).join("")}</tr>
        </thead>
        <tbody>
          ${rows.map(row => `<tr>${row.map(cell => `<td>${escapeHtml(cell)}</td>`).join("")}</tr>`).join("")}
        </tbody>
      </table>
    `;
  }

  function buildDetails(details) {
    return details.map(line => `<div>${escapeHtml(line)}</div>`).join("");
  }

  function exportExcel(title, headers, rows, details = []) {
    if (!rows.length) {
      alert("Nema podataka za export.");
      return;
    }

    const html = `
      <html>
        <head><meta charset="UTF-8" /></head>
        <body>
          <h2>${escapeHtml(title)}</h2>
          ${buildDetails(details)}
          ${buildTable(headers, rows)}
        </body>
      </html>
    `;
    const blob = new Blob([html], { type: "application/vnd.ms-excel;charset=utf-8" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `${safeFileName(title)}.xls`;
    document.body.appendChild(link);
    link.click();
    URL.revokeObjectURL(link.href);
    link.remove();
  }

  let clearActivePrint = null;

  function reportPrintStyles(isWide) {
    return `
      @page { size: A4 ${isWide ? "landscape" : "portrait"}; margin: 12mm; }
      #drrosa-print-report { font: 12px/1.35 Arial, sans-serif; color: #17212b; }
      #drrosa-print-report h1 { font-size: 20px; margin: 0 0 10px; }
      #drrosa-print-report table { width: 100%; border-collapse: collapse; table-layout: fixed; margin-top: 12px; }
      #drrosa-print-report th, #drrosa-print-report td {
        border: 1px solid #d7e0eb; padding: ${isWide ? "4px" : "6px"};
        text-align: left; vertical-align: top; white-space: normal; overflow-wrap: anywhere;
      }
      #drrosa-print-report th { background: #eef4f9; text-transform: uppercase; }
      @media print {
        #drrosa-print-report thead { display: table-header-group; }
        #drrosa-print-report tr { break-inside: avoid; }
      }
    `;
  }

  function openPrintPreview(title, markup, styles) {
    const printWindow = window.open("", "_blank");
    if (!printWindow) {
      alert("Pregledač nije otvorio štampu. Dozvolite novi prozor za PDF pregled i pokušajte ponovo.");
      return;
    }
    printWindow.document.write(`
      <!DOCTYPE html>
      <html lang="sr-Latn">
        <head>
          <meta charset="UTF-8" />
          <title>${escapeHtml(title)}</title>
          <style>
            ${styles}
            @media screen {
              body { padding: 16px; }
              #print-actions { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 16px; }
              #print-actions button { min-height: 38px; padding: 6px 12px; cursor: pointer; }
            }
            @media print { body { margin: 0; } #print-actions { display: none; } }
          </style>
        </head>
        <body>
          <div id="print-actions" aria-label="Radnje za pregled">
            <button type="button" id="print-report">Štampaj / Sačuvaj PDF</button>
            <button type="button" id="close-preview">Zatvori pregled</button>
            <span id="print-status" role="status"></span>
          </div>
          <section id="drrosa-print-report">${markup}</section>
        </body>
      </html>
    `);
    printWindow.document.close();
    printWindow.document.getElementById("print-report").addEventListener("click", () => {
      try {
        printWindow.print();
      } catch {
        printWindow.document.getElementById("print-status").textContent = "Pokrenite štampu iz menija pregledača.";
      }
    });
    printWindow.document.getElementById("close-preview").addEventListener("click", () => printWindow.close());
    printWindow.focus();
  }

  function exportPdf(title, headers, rows, details = []) {
    if (!rows.length) {
      alert("Nema podataka za izvoz.");
      return;
    }

    clearActivePrint?.();
    const markup = `<h1>${escapeHtml(title)}</h1>${buildDetails(details)}${buildTable(headers, rows)}`;
    const styles = reportPrintStyles(headers.length >= 8);
    if (typeof window.print !== "function") {
      openPrintPreview(title, markup, styles);
      return;
    }

    const report = document.createElement("section");
    report.id = "drrosa-print-report";
    report.innerHTML = markup;
    const printStyle = document.createElement("style");
    printStyle.textContent = `
      @media screen { #drrosa-print-report { display: none; } }
      @media print {
        html, body.drrosa-printing { margin: 0; padding: 0; min-height: 0; background: white; overflow: visible; }
        body.drrosa-printing > :not(#drrosa-print-report) { display: none !important; }
        ${styles}
      }
    `;

    const originalTitle = document.title;
    let printTitle;
    const source = document.activeElement;
    function cleanup() {
      window.removeEventListener("afterprint", finishPrint);
      document.removeEventListener("pointerdown", cleanup, true);
      document.removeEventListener("keydown", cleanup, true);
      document.body.classList.remove("drrosa-printing");
      report.remove();
      printStyle.remove();
      if (document.title === printTitle) document.title = originalTitle;
      clearActivePrint = null;
    }
    function finishPrint() {
      cleanup();
      if (document.activeElement === document.body && source?.isConnected) source.focus({ preventScroll: true });
    }

    document.head.appendChild(printStyle);
    document.body.appendChild(report);
    document.body.classList.add("drrosa-printing");
    document.title = title;
    printTitle = document.title;
    clearActivePrint = cleanup;
    window.addEventListener("afterprint", finishPrint, { once: true });
    // Some print dialogs never send afterprint. Clear the prepared report on the next page interaction.
    document.addEventListener("pointerdown", cleanup, { capture: true, once: true });
    document.addEventListener("keydown", cleanup, { capture: true, once: true });
    try {
      window.print();
    } catch {
      cleanup();
      openPrintPreview(title, markup, styles);
    }
  }

  window.DrRosaExport = {
    exportExcel,
    exportPdf
  };
})();
