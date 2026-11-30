const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { createContext, runInContext } = require("node:vm");

const app = readFileSync(join(__dirname, "../app.js"), "utf8");
const draftKey = "travel_form_project_drafts_v1";
const formKey = "travel_form_bootstrap_current_v5";
const themeKey = "travel_form_bootstrap_theme_v2";
const older = "2026-07-01T07:00:00.000Z";
const newer = "2026-07-02T07:00:00.000Z";

function draft(id, destination, overrides = {}) {
    return {
        id,
        projectName: destination,
        documentName: destination,
        createdAt: older,
        updatedAt: older,
        state: { docDate: "2026-07-01", destination, purpose: "Installation", installerName: "Wahyu" },
        ...overrides
    };
}

function backupFile(drafts, overrides = {}) {
    const text = JSON.stringify({
        format: "travel-expense-backup", version: 1, exportedAt: newer, drafts, ...overrides
    });
    return { size: Buffer.byteLength(text), text: async () => text };
}

function harness(localDrafts = []) {
    const storage = new Map([[formKey, "active form"], [themeKey, "light"]]);
    if (localDrafts.length) storage.set(draftKey, JSON.stringify(localDrafts));
    const writes = [];
    const messages = [];
    let confirmation;
    let failWrite = false;
    let download;
    let confirm = async () => true;
    const context = createContext({
        performance,
        structuredClone,
        atob,
        Blob,
        console: { error() {} },
        document: {
            addEventListener() {},
            getElementById() { return null; },
            body: { appendChild() {} },
            createElement() {
                return { click() { download.name = this.download; }, remove() {} };
            }
        },
        URL: {
            createObjectURL(blob) { download = { blob }; return "blob:backup"; },
            revokeObjectURL() {}
        },
        window: { setTimeout(fn) { fn(); } },
        localStorage: {
            getItem(key) { return storage.get(key) ?? null; },
            setItem(key, value) {
                if (failWrite) throw new Error("QuotaExceededError");
                writes.push(key);
                storage.set(key, value);
            }
        },
        toast(message) { messages.push(message); },
        async confirmRestore(options) { confirmation = options; return confirm(); }
    });
    const evaluate = (code) => runInContext(code, context);
    evaluate(app);
    evaluate("showToast = toast; showConfirmDialog = confirmRestore;");
    return {
        storage, writes, messages, evaluate,
        get confirmation() { return confirmation; },
        get download() { return download; },
        get drafts() { return JSON.parse(storage.get(draftKey) || "[]"); },
        set failWrite(value) { failWrite = value; },
        set confirm(value) { confirm = value; },
        restore(file) { context.file = file; return evaluate("restoreDraftBackup(file)"); }
    };
}

test("backup restores both tabs and images without touching the current form or theme", async () => {
    const source = harness();
    source.evaluate(`
        applyStoredState({
            docDate: "2026-07-01", companyName: "PT Example", department: "Ops",
            destination: "Customer", purpose: "Installation", installerName: "Wahyu",
            salesName: "Sales", preparedBy: "Ari", checkedBy: "Ayu", approvedBy: "Dewi",
            submissionStartDate: "2026-07-03", submissionEndDate: "2026-07-05",
            realisasiDestination: "Lokasi Cadangan", realisasiInfoManualEdit: { destination: true },
            companyLogo: "data:image/png;base64,AAAA", companyLogoUseDefault: false,
            preparedSign: "data:image/jpeg;base64,BBBB", noteText: "Catatan & perjalanan",
            advanceCosts: [{ id: "item-1", type: "item", description: "Taxi", rp: 50000, usd: "" }],
            realisasiBaseCosts: [{ id: "item-1", type: "item", description: "Taxi", rp: 50000, usd: "" }],
            realisasiCosts: [{ id: "item-1", type: "item", description: "Taxi", rp: 45000, usd: 5 }],
            realisasiManualEdit: true
        });
        saveDraftToCollection();
        state.destination = "Aktif Belum Disimpan";
    `);
    const beforeDownload = new Map(source.storage);
    source.writes.length = 0;
    source.evaluate("downloadDraftBackup()");
    assert.deepEqual(source.storage, beforeDownload);
    assert.equal(source.writes.length, 0);
    assert.match(source.download.name, /^travel-expense-backup-\d{4}-\d{2}-\d{2}\.json$/);
    const backup = JSON.parse(await source.download.blob.text());
    assert.deepEqual(Object.keys(backup), ["format", "version", "exportedAt", "drafts"]);

    const target = harness();
    const activeForm = target.evaluate("JSON.stringify(state)");
    await target.restore(source.download.blob);
    assert.deepEqual(target.drafts, source.drafts);
    assert.deepEqual(target.writes, [draftKey]);
    assert.equal(target.evaluate("JSON.stringify(state)"), activeForm);
    assert.equal(target.storage.get(formKey), "active form");
    assert.equal(target.storage.get(themeKey), "light");
    assert.equal(target.evaluate('ensureCurrentStateSavedForOutput("download PDF")'), false);
    target.evaluate(`loadDraftFromCollection(${JSON.stringify(target.drafts[0].id)})`);
    assert.equal(target.evaluate('ensureCurrentStateSavedForOutput("download PDF")'), true);
});

test("backup and restore recognize older PNG and JPEG data and preserve original documents", async () => {
    const png = readFileSync(join(__dirname, "../assets/img/icon.png")).toString("base64");
    const jpeg = "/9j/4AAQSkZJRg==";
    const original = draft("older", "Acme");
    Object.assign(original.state, {
        companyLogo: `data:application/octet-stream;base64,${png}`,
        preparedSign: `data:;base64,${jpeg}`,
        advanceCosts: [{ type: "item", description: "Taxi", rp: 50000, usd: null }],
        receiptUsd: null
    });
    const source = harness([original]);
    const raw = source.storage.get(draftKey);
    source.evaluate("downloadDraftBackup()");
    assert.equal(source.storage.get(draftKey), raw);
    assert.deepEqual(source.writes, []);

    const { state: exported } = JSON.parse(await source.download.blob.text()).drafts[0];
    assert.equal(exported.companyLogo, `data:image/png;base64,${png}`);
    assert.equal(exported.preparedSign, `data:image/jpeg;base64,${jpeg}`);
    assert.equal(exported.advanceCosts[0].usd, "");
    assert.equal(exported.advanceCosts[0].rp, 50000);
    assert.equal(exported.receiptUsd, "");

    const restored = harness();
    await restored.restore(backupFile([original]));
    assert.deepEqual(restored.drafts[0].state, exported);

    await source.restore(backupFile([draft("new", "Beryl")]));
    assert.deepEqual(source.drafts.find(entry => entry.id === original.id).state, original.state);
    assert.deepEqual(source.writes, [draftKey]);
});

test("backup identifies the first rejected document and section without exposing the data", async () => {
    const valid = draft("valid", "Acme");
    const invalid = draft("invalid", "Beryl");
    invalid.state.companyLogo = "data:application/octet-stream;base64,SGVsbG8=";
    const source = harness([valid, invalid]);
    const raw = source.storage.get(draftKey);
    source.evaluate("downloadDraftBackup()");
    assert.equal(source.download, undefined);
    assert.match(source.messages.at(-1), /Backup gagal pada dokumen .*Beryl.*: format logo perusahaan tidak dikenali/);
    assert.doesNotMatch(source.messages.at(-1), /SGVsbG8=/);
    assert.equal(source.storage.get(draftKey), raw);
    assert.deepEqual(source.writes, []);

    const target = harness();
    await target.restore(backupFile([valid, invalid]));
    assert.match(target.messages.at(-1), /Restore gagal pada dokumen "Beryl": format logo perusahaan tidak dikenali/);
    assert.equal(target.confirmation, undefined);
    assert.deepEqual(target.writes, []);
});

test("restore merges newer documents, keeps local IDs and ties, and is idempotent", async () => {
    const local = [draft("a", "Acme"), draft("b", "Beryl", { updatedAt: newer }), draft("c", "Citra")];
    const incoming = [
        draft("remote-a", "ACME", { updatedAt: newer }), draft("remote-b", "Beryl"),
        draft("remote-c", "Citra"), draft("b", "Duta"), draft("remote-d", "Duta")
    ];
    const env = harness(local);
    const file = backupFile(incoming);
    await env.restore(file);
    assert.match(env.confirmation.message, /1 dokumen baru, 1 diperbarui, dan 3 dilewati/);
    assert.equal(env.drafts.length, 4);
    assert.equal(env.drafts.find(item => item.id === "a").updatedAt, newer);
    assert.equal(env.drafts.find(item => item.id === "b").state.destination, "Beryl");
    assert.equal(env.drafts.find(item => item.id === "c").state.destination, "Citra");
    assert.notEqual(env.drafts.find(item => item.state.destination === "Duta").id, "b");
    assert.equal(new Set(env.drafts.map(item => item.id)).size, 4);
    const stored = env.storage.get(draftKey);
    await env.restore(file);
    assert.equal(env.storage.get(draftKey), stored);
    assert.deepEqual(env.writes, [draftKey]);
});

test("restore handles createdAt ties and legacy drafts identified only by ID", async () => {
    const local = [draft("a", "Acme", { updatedAt: newer })];
    const incoming = [
        draft("other", "Acme", { createdAt: newer, updatedAt: newer }),
        draft("a", "Legacy", { state: { noteText: "Catatan" } })
    ];
    const env = harness(local);
    const file = backupFile(incoming);
    await env.restore(file);
    assert.equal(env.drafts.find(item => item.id === "a").createdAt, newer);
    assert.equal(env.drafts.find(item => item.id !== "a").state.noteText, "Catatan");
    await env.restore(file);
    assert.equal(env.drafts.length, 2);
    assert.deepEqual(env.writes, [draftKey]);
});

test("restore does not write on cancellation, stale collection, or quota failure", async () => {
    const env = harness([draft("a", "Acme")]);
    const raw = env.storage.get(draftKey);
    const file = backupFile([draft("b", "Beryl")]);
    env.confirm = async () => false;
    await env.restore(file);
    assert.equal(env.storage.get(draftKey), raw);

    env.confirm = async () => {
        env.storage.set(draftKey, JSON.stringify([draft("c", "Citra")]));
        return true;
    };
    await env.restore(file);
    assert.equal(env.drafts[0].id, "c");
    assert.match(env.messages.at(-1), /Daftar dokumen berubah/);

    env.confirm = async () => true;
    env.failWrite = true;
    await env.restore(file);
    assert.equal(env.drafts[0].id, "c");
    assert.match(env.messages.at(-1), /penyimpanan browser sedang penuh/);
    assert.deepEqual(env.writes, []);
});

test("invalid backups are rejected before confirmation or storage changes", async () => {
    const local = [draft("a", "Acme")];
    for (const file of [
        { size: 1, text: async () => "{" },
        { size: 16 * 1024 * 1024 + 1, text: async () => assert.fail("oversized file was read") },
        backupFile([], { version: 2 }),
        backupFile([draft("b", "Beryl"), { id: "invalid" }]),
        backupFile([draft("b", "Beryl", { state: { advanceCosts: [{}] } })]),
        backupFile([draft("b", "Beryl", { state: { companyLogo: "https://example.com/logo.png" } })])
    ]) {
        const env = harness(local);
        await env.restore(file);
        assert.equal(env.confirmation, undefined);
        assert.deepEqual(env.writes, []);
        assert.deepEqual(env.drafts, local);
    }
});

test("an empty backup does not download and a corrupt local collection is not overwritten", async () => {
    const env = harness();
    env.evaluate("downloadDraftBackup()");
    assert.equal(env.download, undefined);
    assert.match(env.messages.at(-1), /Belum ada dokumen/);
    env.storage.set(draftKey, "not-json");
    await env.restore(backupFile([draft("a", "Acme")]));
    assert.equal(env.storage.get(draftKey), "not-json");
    assert.equal(env.confirmation, undefined);
    assert.deepEqual(env.writes, []);
});
