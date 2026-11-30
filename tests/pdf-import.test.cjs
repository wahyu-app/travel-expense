const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join, resolve } = require("node:path");
const { pathToFileURL } = require("node:url");
const { execFileSync } = require("node:child_process");
const { test } = require("node:test");
const { createContext, runInContext } = require("node:vm");

const root = join(__dirname, "..");
const app = readFileSync(join(root, "app.js"), "utf8");
const parserSource = readFileSync(join(root, "pdf-import.js"), "utf8");
const logo = `data:image/png;base64,${readFileSync(join(root, "assets/img/company-logo.png")).toString("base64")}`;
const deps = process.env.TRAVEL_PDF_TEST_DEPS && resolve(process.env.TRAVEL_PDF_TEST_DEPS);
const integration = (name, fn) => test(name, { skip: !deps && "Set TRAVEL_PDF_TEST_DEPS to run real PDF integration tests" }, fn);
const draftKey = "travel_form_project_drafts_v1";

function harness(options = {}) {
    const storage = new Map();
    const messages = [];
    const ui = { tab: "", saved: null, confirm: false };
    const context = createContext({
        performance, structuredClone, TextEncoder, TextDecoder, atob, btoa, setTimeout, clearTimeout,
        document: { addEventListener() {}, getElementById() { return null; }, createElement: options.createCanvas },
        window: { jspdf: { jsPDF: options.jsPDF }, matchMedia: () => ({ matches: false }) },
        localStorage: {
            getItem: key => storage.get(key) ?? null,
            setItem: (key, value) => storage.set(key, value)
        },
        log: (message) => messages.push(message), ui, logo,
        button: { innerHTML: "Download", disabled: false }
    });
    const run = code => runInContext(code, context);
    run(parserSource);
    run(options.source || app);
    run(`getPdfImageInfo = async src => src ? { data: src, width: 400, height: 158, format: "PNG" } : null;`);
    if (!options.source) run(`
        showToast = log; showConfirmDialog = async ({message}) => { ui.confirmation = message; return ui.confirm; };
        clearSaveValidationState = fillStaticFields = renderAllCostEditors = closeDraftModal = () => {};
        activateDocTab = id => { ui.tab = id; };
    `);
    return { run, context, ui, storage, messages, pdf: run("travelExpensePdf") };
}

const currentState = `
    const rows = [
        { id: "a", type: "item", description: "Taxi", rp: 50000, usd: "" },
        { id: "b", type: "sub", description: "Parkir", rp: 10000, usd: "" },
        { id: "c", type: "item", description: "Hotel", rp: "", usd: 12 }
    ];
    applyStoredState({
        docDate: "2026-07-01", realisasiDocDate: "2026-07-15", realisasiDocDateManualEdit: true,
        companyName: "PT Contoh", department: "Ops", destination: "Beryl", purpose: "Cek lokasi",
        realisasiDestination: "Gedung Beryl", poNumber: "0002", installerName: "Wahyu", salesName: "Ayu",
        projectDurationCount: "2", submissionStartDate: "2026-07-03", submissionEndDate: "2026-07-04",
        preparedBy: "Ari", checkedBy: "Dewi", approvedBy: "Bima", noteText: "Simpan nota & rékap.",
        companyLogo: logo, preparedSign: logo, approvedSign: logo, companyLogoUseDefault: false,
        advanceCosts: rows, realisasiBaseCosts: rows, realisasiCosts: [rows[2], rows[0]], realisasiManualEdit: true
    });
    document.querySelectorAll = () => [];
    syncProjectDurationDisplay(); syncSubmissionPeriodDisplay();
`;

const legacyRealisasi = {
    source: "legacy", docType: "realisasi", date: "2026-07-01",
    fields: {
        companyName: "", department: "Ops", destination: "Beryl", purpose: "Cek Lokasi", poNumber: "0002",
        installerName: "Wahyu", salesName: "Ayu", projectDurationCount: "2", projectDurationUnit: "hari"
    },
    names: { preparedBy: "", checkedBy: "", approvedBy: "" },
    images: {}, noteText: "", warnings: [],
    costs: [{ type: "item", description: "Taxi", rp: 50000, usd: 12 }],
    receiptTotals: { rp: 0, usd: "" }
};

function applyLegacyRealisasi(env, overrides = {}) {
    env.context.imported = { ...legacyRealisasi, ...overrides };
    env.run("applyStoredState(createPdfImportState(imported));");
}

test("legacy Realisasi copies the visible information and allows Save only for genuinely missing fields", async () => {
    const env = harness();
    applyLegacyRealisasi(env);
    assert.equal(env.run("state.docDate"), "2026-07-01");
    assert.equal(env.run("state.docDate"), env.run("state.realisasiDocDate"));
    assert.equal(env.run("state.destination"), env.run("state.realisasiDestination"));
    assert.equal(env.run("state.approvedBy"), "");
    assert.equal(env.run("state.companyName"), "");
    assert.equal(env.run(`ensureCurrentStateSavedForOutput("mencetak PDF")`), false);
    await env.run("handleSaveDraftAction()");
    assert.equal(env.run(`ensureCurrentStateSavedForOutput("mencetak PDF")`), true);
    assert.equal(env.ui.confirmation, undefined);

    env.run(`
        document.querySelectorAll = selector => selector === ".sync-field" ? [company] : [];
        renderPreview = () => {};
        const listeners = {};
        const company = { dataset: { key: "companyName" }, value: "", addEventListener: (event, cb) => { listeners[event] = cb; } };
        bindStaticFields();
        company.value = "  "; listeners.input();
    `);
    assert.equal(env.run("validateStateBeforeSave().ok"), true);
    env.run('company.value = "PT Contoh"; listeners.input(); company.value = ""; listeners.input();');
    assert.equal(env.run("validateStateBeforeSave().focusKey"), "companyName");

    applyLegacyRealisasi(env, { date: "", unreadableRequiredKeys: ["docDate"] });
    assert.equal(env.run("validateStateBeforeSave().focusKey"), "docDate");
    applyLegacyRealisasi(env, { date: "" });
    assert.equal(env.run("validateStateBeforeSave().ok"), true);
    env.run('state.realisasiSubmissionStartDate = "2026-07-02"; state.realisasiSubmissionEndDate = "2026-07-01";');
    assert.equal(env.run("validateStateBeforeSave().focusKey"), "realisasiSubmissionEndDate");
    env.run('applyStoredState({});');
    assert.equal(env.run("validateStateBeforeSave().focusKey"), "docDate");
});

test("saving a matching legacy import requires confirmation and later edits update the same entry", async () => {
    const env = harness();
    env.run(currentState);
    await env.run("handleSaveDraftAction()");
    const saved = new Map(env.storage);
    const [{ id }] = JSON.parse(saved.get(draftKey));
    applyLegacyRealisasi(env);
    await env.run("handleSaveDraftAction()");
    assert.match(env.ui.confirmation, /identitas yang sama/);
    assert.deepEqual(env.storage, saved);
    assert.equal(env.run(`ensureCurrentStateSavedForOutput("download PDF")`), false);

    env.ui.confirm = true;
    await env.run("handleSaveDraftAction()");
    let drafts = JSON.parse(env.storage.get(draftKey));
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0].id, id);
    assert.equal(drafts[0].state.advanceCosts[0].receiptOnly, true);
    assert.equal(env.run(`loadDraftFromCollection(${JSON.stringify(id)}).loaded`), true);
    env.ui.confirmation = undefined;
    env.ui.confirm = false;
    env.run('state.destination = "Koreksi Tujuan";');
    await env.run("handleSaveDraftAction()");
    drafts = JSON.parse(env.storage.get(draftKey));
    assert.equal(env.ui.confirmation, undefined);
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0].id, id);
    assert.equal(drafts[0].state.destination, "Koreksi Tujuan");
});

test("receipt-only amounts are editable without copying to actual costs and survive a backup restore", async () => {
    const env = harness();
    env.run("renderPreview = () => {};");
    for (const [rp, usd] of [[0, 0], [0, ""], ["", 0], ["", ""]]) {
        applyLegacyRealisasi(env, { receiptTotals: { rp, usd } });
        if (rp === "" && usd === "") {
            assert.equal(env.run("state.advanceCosts.length"), 0);
        } else {
            assert.equal(env.run("state.advanceCosts.length"), 1);
            assert.equal(env.run("state.advanceCosts[0].rp"), rp);
            assert.equal(env.run("state.advanceCosts[0].usd"), usd);
        }
    }
    applyLegacyRealisasi(env, { receiptTotals: { rp: 75000, usd: 0 } });
    assert.equal(env.run("getDifferenceTotals().rp"), 25000);
    assert.equal(env.run("getDifferenceTotals().usd"), -12);
    env.run(`
        updateCostRowField({ dataset: { costDoc: "ump", rowIndex: "0", rowField: "rp" }, value: "80.000" });
        state.advanceCosts.push({ id: "ordinary", type: "item", description: "Hotel", rp: 10000, usd: "" });
        syncRealisasiCostsFromAdvance();
    `);
    assert.equal(env.run("getAdvanceTotals().rp"), 90000);
    assert.equal(env.run("state.realisasiCosts.map(row => row.description).join(',')"), "Hotel,Taxi");
    env.run('deleteCostRowByIndex("realisasi", 0);');
    await env.run("handleSaveDraftAction()");

    const fresh = harness();
    fresh.context.backup = JSON.stringify({
        format: "travel-expense-backup", version: 1, exportedAt: new Date().toISOString(),
        drafts: JSON.parse(env.storage.get(draftKey))
    });
    fresh.run(`
        const planned = planDraftRestore([], parseDraftBackup(backup));
        writeDraftEntries(planned.drafts);
        loadDraftFromCollection(planned.drafts[0].id);
        renderPreview = () => {};
    `);
    assert.equal(fresh.run("state.advanceCosts[0].receiptOnly"), true);
    assert.equal(fresh.run("state.advanceCosts[0].rp"), 80000);
    assert.equal(fresh.run("state.advanceCosts[0].usd"), 0);
    assert.equal(fresh.run("state.legacyRealisasiImport.missingKeys.includes('companyName')"), true);
    assert.equal(fresh.run("validateStateBeforeSave().ok"), true);
    fresh.run('deleteCostRowByIndex("ump", 0);');
    assert.equal(fresh.run("getAdvanceTotals().rp"), 10000);
    assert.equal(fresh.run("state.realisasiCosts.map(row => row.description).join(',')"), "Taxi");
});

test("PDF imports replace only the active form after confirmation and still require Save", async () => {
    const env = harness();
    env.run(currentState);
    const original = env.run("JSON.stringify(state)");
    env.run(`
        const snapshot = clone(state);
        snapshot.destination = "Duta";
        travelExpensePdf.readFile = async () => ({ source: "snapshot", docType: "realisasi", state: snapshot });
    `);
    await env.run("loadDraftFromPdf({}, () => true)");
    assert.equal(env.run("JSON.stringify(state)"), original);
    env.ui.confirm = true;
    await env.run("loadDraftFromPdf({}, () => false)");
    assert.equal(env.run("JSON.stringify(state)"), original);
    await env.run("loadDraftFromPdf({}, () => true)");
    assert.equal(env.run("state.destination"), "Duta");
    assert.equal(env.run("JSON.stringify(state.realisasiCosts.map(row => row.id))"), '["c","a"]');
    assert.equal(env.ui.tab, "tab-realisasi");
    assert.equal(env.storage.has(draftKey), false);
    assert.equal(env.run('ensureCurrentStateSavedForOutput("download PDF")'), false);
    assert.equal(env.run("saveDraftToCollection().ok"), true);
    assert.equal(env.run('ensureCurrentStateSavedForOutput("download PDF")'), true);
    const saved = env.run("JSON.stringify(state)");
    env.run(`snapshot.companyLogo = "https://example.com/logo.png";`);
    await env.run("loadDraftFromPdf({}, () => true)");
    assert.match(env.messages.at(-1), /format logo perusahaan tidak dikenali/);
    assert.equal(env.run("JSON.stringify(state)"), saved);
    env.run('snapshot.companyLogo = logo; snapshot.docDate = "2026-02-31";');
    await env.run("loadDraftFromPdf({}, () => true)");
    assert.match(env.messages.at(-1), /tanggal dokumen atau periode pengajuan tidak valid/);
    assert.equal(env.run("JSON.stringify(state)"), saved);
});

test("PDF files are size-checked and format-checked before loading the parser", async () => {
    const { pdf } = harness();
    await assert.rejects(pdf.readFile({ size: 32 * 1024 * 1024 + 1 }), /32 MB/);
    await assert.rejects(pdf.readFile(new Blob(["not a PDF"])), /bukan PDF/);
    await assert.rejects(pdf.readFile({ size: 3, async arrayBuffer() { throw new Error(); } }), /tidak bisa dibaca/);
});

async function drivers() {
    const reader = await import(pathToFileURL(join(deps, "pdfjs-dist/legacy/build/pdf.mjs")));
    const { jsPDF } = require(join(deps, "jspdf"));
    const { createCanvas } = require(join(deps, "@napi-rs/canvas"));
    const create = () => createCanvas(1, 1);
    const withPdf = async (document, callback) => {
        const buffer = document instanceof ArrayBuffer ? document : document.output("arraybuffer");
        const task = reader.getDocument({
            data: new Uint8Array(buffer.slice(0)), disableFontFace: true,
            standardFontDataUrl: join(deps, "pdfjs-dist/standard_fonts/"),
            isOffscreenCanvasSupported: false, useWasm: false, maxImageSize: 2 * 1024 * 1024
        });
        try { return await callback(await task.promise, reader); } finally { await task.destroy(); }
    };
    return { jsPDF, create, withPdf };
}

integration("Download embeds both tabs without changing the visible PDF; Print does not embed data", async () => {
    const { jsPDF, create, withPdf } = await drivers();
    let saved;
    const env = harness({ createCanvas: create, jsPDF: function (...args) {
        const pdf = new jsPDF(...args);
        pdf.save = name => { saved = { name, bytes: pdf.output("arraybuffer") }; };
        return pdf;
    } });
    env.run(currentState);
    await env.run("downloadPdf(button)");
    assert.equal(saved, undefined);
    env.run("saveDraftToCollection(); getActiveDocType = () => ui.docType;");
    for (const docType of ["ump", "realisasi"]) {
        env.ui.docType = docType;
        const expected = env.run("JSON.stringify(state)");
        const job = env.run("downloadPdf(button)");
        env.ui.docType = docType === "ump" ? "realisasi" : "ump";
        await job;
        assert.equal(saved.name, docType === "ump" ? "uang-muka-perjalanan.pdf" : "realisasi-biaya-perjalanan.pdf");
        const visible = await withPdf(saved.bytes, async (pdf, reader) => {
            const result = await env.pdf.readDocument(pdf, reader);
            assert.equal(result.source, "snapshot");
            assert.equal(result.docType, docType);
            assert.equal(JSON.stringify(result.state), expected);
            return (await (await pdf.getPage(1)).getTextContent()).items.map(item => item.str);
        });
        const printed = await env.run(`buildVectorPdfDocument({ docType: "${docType}", autoPrint: true })`);
        await withPdf(printed, async pdf => {
            assert.equal((await pdf.getMetadata()).metadata, null);
            assert.deepEqual((await (await pdf.getPage(1)).getTextContent()).items.map(item => item.str), visible);
        });
    }
});

integration("text-based legacy PDFs restore rows across pages and map repeated images by slot", async () => {
    const { jsPDF, create, withPdf } = await drivers();
    const env = harness({ jsPDF, createCanvas: create });
    env.run(currentState);
    env.run(`
        state.advanceCosts = Array.from({length: 58}, (_, i) => ({
            id: String(i), type: i % 3 ? "item" : "sub", description: i === 2 ? "Biaya transportasi ".repeat(12).trim() : "Biaya",
            rp: i % 3 ? 123500 : "", usd: i % 3 ? "" : 12
        }));
        syncRealisasiCostsFromAdvance({ force: true });
        state.noteText = "Catatan pertama\\nCatatan kedua";
    `);
    const pdf = await env.run('buildVectorPdfDocument({ docType: "realisasi" })');
    const result = await withPdf(pdf, (document, reader) => {
        assert.ok(document.numPages > 1);
        return env.pdf.readDocument(document, reader);
    });
    assert.equal(result.docType, "realisasi");
    assert.equal(result.date, "2026-07-15");
    assert.equal(result.fields.salesName, "Ayu");
    assert.equal(result.fields.destination, "Gedung Beryl");
    assert.equal(result.costs.length, 58);
    assert.equal(result.costs[0].type, "sub");
    assert.equal(result.costs[0].usd, 12);
    assert.equal(result.costs[1].rp, 123500);
    assert.match(result.costs[2].description, /Biaya Transportasi/);
    assert.equal(result.noteText, "Catatan pertama\nCatatan kedua");
    assert.equal(result.names.checkedBy, "Dewi");
    assert.match(result.images.companyLogo, /^data:image\/png;base64,/);
    assert.equal(result.images.preparedSign, result.images.companyLogo);
    assert.equal(result.images.checkedSign, "");
    assert.equal(result.images.approvedSign, result.images.preparedSign);
    assert.equal(result.receiptTotals.usd, 240);
    assert.equal(result.warnings.length, 0);

    env.context.imported = result;
    env.run("applyStoredState(createPdfImportState(imported));");
    assert.equal(env.run("state.advanceCosts.length"), 1);
    assert.equal(env.run("state.advanceCosts[0].description"), "Total Uang Muka (dari PDF)");
    assert.equal(env.run("state.advanceCosts[0].usd"), 240);
    assert.equal(env.run("state.docDate"), "2026-07-15");
    assert.equal(env.run("state.destination"), "Gedung Beryl");
    assert.equal(env.run("state.realisasiCosts.length"), 58);
    assert.match(env.run("getPdfImportConfirmation(imported)"), /Tanggal Realisasi dipakai sebagai Tanggal Pengajuan/);
});

integration("legacy PDFs without printed dates or names can be saved and downloaded as editable PDFs", async () => {
    const { jsPDF, create, withPdf } = await drivers();
    let downloaded;
    const env = harness({ createCanvas: create, jsPDF: function (...args) {
        const pdf = new jsPDF(...args);
        pdf.save = () => { downloaded = pdf.output("arraybuffer"); };
        return pdf;
    } });
    env.run(`
        applyStoredState({ companyName: "", approvedBy: "", noteText: "", companyLogoUseDefault: false,
            advanceCosts: [{ id: "advance", type: "item", description: "Biaya", rp: 0, usd: 0 }],
            realisasiBaseCosts: [{ id: "advance", type: "item", description: "Biaya", rp: 0, usd: 0 }],
            realisasiCosts: [{ type: "item", description: "Taxi", rp: 24000, usd: "" }], realisasiManualEdit: true
        });
        getActiveDocType = () => "realisasi";
    `);
    const pdf = await env.run("buildVectorPdfDocument()");
    const legacy = await withPdf(pdf, env.pdf.readDocument);
    assert.equal(legacy.date, "");
    assert.equal(legacy.unreadableRequiredKeys.length, 0);
    assert.equal(legacy.names.approvedBy, "");
    assert.equal(legacy.receiptTotals.rp, 0);
    assert.equal(legacy.receiptTotals.usd, 0);

    env.run('state.realisasiSubmissionPeriod = "3 Juli 2026 s/d 2 Juli 2026";');
    const invalidPeriod = await withPdf(await env.run("buildVectorPdfDocument()"), env.pdf.readDocument);
    env.context.imported = invalidPeriod;
    env.run("applyStoredState(createPdfImportState(imported));");
    assert.equal(env.run("validateStateBeforeSave().focusKey"), "submissionStartDate");

    env.context.imported = legacy;
    env.run("applyStoredState(createPdfImportState(imported));");
    await env.run("downloadPdf(button)");
    assert.equal(downloaded, undefined);
    await env.run("handleSaveDraftAction()");
    await env.run("downloadPdf(button)");
    const snapshot = await withPdf(downloaded, env.pdf.readDocument);
    assert.equal(snapshot.source, "snapshot");

    const reopened = harness();
    reopened.context.imported = snapshot;
    reopened.run("applyStoredState(createPdfImportState(imported));");
    assert.equal(reopened.run("state.advanceCosts[0].receiptOnly"), true);
    assert.equal(reopened.run("state.legacyRealisasiImport.missingKeys.includes('docDate')"), true);
    assert.equal(reopened.run("state.legacyRealisasiImport.missingKeys.includes('approvedBy')"), true);
    assert.equal(reopened.run("getDifferenceTotals().rp"), -24000);
    assert.equal(reopened.run("validateStateBeforeSave().ok"), true);
});

integration("early vector PDFs with two-line amount headers remain readable", async () => {
    const { jsPDF, create, withPdf } = await drivers();
    const source = execFileSync("git", ["show", "e038e83:app.js"], { cwd: root, encoding: "utf8" });
    const env = harness({ jsPDF, createCanvas: create, source });
    const pdf = await env.run(`
        getActiveDocType = () => "ump";
        applyStoredState({ companyName: "PT Contoh", docDate: "2026-07-01", destination: "Beryl",
            salesName: "Ayu", preparedBy: "Ari", projectDuration: "12 hari",
            submissionPeriod: "03 Juli 2026 s/d 08 Juli 2026",
            advanceCosts: [{ type: "item", description: "Taxi", rp: 140000, usd: "" }]
        });
        buildVectorPdfDocument();
    `);
    const result = await withPdf(pdf, env.pdf.readDocument);
    assert.equal(result.docType, "ump");
    assert.equal(result.fields.salesName, "Ayu");
    assert.equal(result.fields.companyName, "PT CONTOH");
    assert.equal(result.fields.projectDurationCount, "12");
    assert.equal(result.costs[0].rp, 140000);
});

integration("ambiguous images are not reassigned and totals that disagree are rejected", async () => {
    const { jsPDF, create, withPdf } = await drivers();
    const env = harness({ jsPDF, createCanvas: create });
    env.run(currentState);
    env.run(`
        const drawSignatures = drawVectorPdfSignatures;
        drawVectorPdfSignatures = (pdf, data, images, cursor) => {
            drawSignatures(pdf, data, images, cursor);
            pdf.addImage(logo, "PNG", 28, cursor.y - 20, 20, 5);
        };
    `);
    const ambiguous = await env.run('buildVectorPdfDocument({ docType: "ump" })');
    const result = await withPdf(ambiguous, env.pdf.readDocument);
    assert.equal(result.images.preparedSign, "");
    assert.match(result.images.approvedSign, /^data:image\/png;base64,/);
    assert.match(result.warnings.join(" "), /PREPARED BY tidak bisa dipulihkan/);

    env.run(`
        const makeData = getVectorPdfData;
        getVectorPdfData = (...args) => {
            const data = makeData(...args);
            data.activeTotals.rp += 1;
            return data;
        };
    `);
    const inconsistent = await env.run('buildVectorPdfDocument({ docType: "ump" })');
    await assert.rejects(withPdf(inconsistent, env.pdf.readDocument), /Jumlah item tidak cocok/);
});

integration("image-only PDFs, unrelated templates and invalid snapshots are rejected", async () => {
    const { jsPDF, create, withPdf } = await drivers();
    const env = harness({ jsPDF, createCanvas: create });
    const scan = new jsPDF();
    scan.addImage(logo, "PNG", 15, 15, 30, 10);
    await assert.rejects(withPdf(scan, env.pdf.readDocument), /PDF berupa gambar/);
    const other = new jsPDF();
    other.text("Unrelated document", 15, 15);
    await assert.rejects(withPdf(other, env.pdf.readDocument), /Template PDF Travel Expense tidak dikenali/);
    other.addMetadata("not valid base64!", "https://wahyu.app/ns/travel-expense/pdf/");
    await assert.rejects(withPdf(other, env.pdf.readDocument), /Data formulir di dalam PDF tidak valid/);
});
