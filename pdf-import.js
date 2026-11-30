const travelExpensePdf = (() => {
    const PDF_JS_BASE = "https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438";
    const SNAPSHOT_NAMESPACE = "https://wahyu.app/ns/travel-expense/pdf/";
    const SNAPSHOT_FORMAT = "travel-expense-pdf";
    const SNAPSHOT_VERSION = 1;
    const MAX_FILE_BYTES = 32 * 1024 * 1024;
    const MAX_SNAPSHOT_CHARS = 16 * 1024 * 1024;
    const MAX_IMAGE_PIXELS = 2 * 1024 * 1024;
    const POINT_TO_MM = 25.4 / 72;
    const MARGIN = 9;
    const TABLE_RIGHT = 201;
    const NUMBER_END = MARGIN + 34 * 210 / 794;
    const USD_START = TABLE_RIGHT - 132 * 210 / 794;
    const RP_START = USD_START - 132 * 210 / 794;
    const EPSILON = .35;
    const IDENTITY = [1, 0, 0, 1, 0, 0];
    const FOOTER = /^(?:powered by travel expense|travel expense by wahyu|page \d+ of \d+)$/i;
    const MONTHS = "Januari Februari Maret April Mei Juni Juli Agustus September Oktober November Desember".split(" ");
    const DATE_PATTERN = new RegExp(`\\b(\\d{1,2})\\s+(${MONTHS.join("|")})\\s+(\\d{4})\\b`, "gi");
    const INFO_FIELDS = [
        ["DEPARTEMEN", "department"], ["TUJUAN", "destination"], ["KEPERLUAN", "purpose"], ["NO. PO", "poNumber"],
        ["LAMA PROJECT", "projectDuration"], ["PENGAJUAN", "submissionPeriod"],
        ["NAMA INSTALLER/ENGINEER", "installerName"], ["NAMA SALES", "salesName"]
    ];
    const SIGNATURES = [
        ["PREPARED BY :", "preparedBy", "preparedSign"],
        ["CHECKED BY :", "checkedBy", "checkedSign"],
        ["APPROVED BY :", "approvedBy", "approvedSign"]
    ];

    class PdfImportError extends Error {}

    let readerPromise;

    function loadReader() {
        if (!readerPromise) {
            readerPromise = import(`${PDF_JS_BASE}/legacy/build/pdf.mjs`).then(reader => {
                reader.GlobalWorkerOptions.workerSrc = `${PDF_JS_BASE}/legacy/build/pdf.worker.mjs`;
                return reader;
            }).catch(() => {
                readerPromise = null;
                throw new PdfImportError("Pembaca PDF tidak bisa dimuat. Periksa koneksi internet, lalu coba lagi.");
            });
        }
        return readerPromise;
    }

    function attachSnapshot(pdf, { docType, state }) {
        const bytes = new TextEncoder().encode(JSON.stringify({
            format: SNAPSHOT_FORMAT, version: SNAPSHOT_VERSION, docType, state
        }));
        if (Math.ceil(bytes.length / 3) * 4 > MAX_SNAPSHOT_CHARS) {
            throw new Error("Data formulir terlalu besar untuk disertakan dalam PDF.");
        }
        let binary = "";
        for (let offset = 0; offset < bytes.length; offset += 8192) {
            binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
        }
        pdf.addMetadata(btoa(binary), SNAPSHOT_NAMESPACE);
    }

    function readSnapshot(metadata) {
        if (!metadata?.getRaw()?.includes(SNAPSHOT_NAMESPACE)) return null;
        const encoded = metadata.get("jspdf:metadata");
        let snapshot;
        try {
            if (!encoded || encoded.length > MAX_SNAPSHOT_CHARS) throw new Error();
            const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
            snapshot = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
        } catch {
            throw new PdfImportError("Data formulir di dalam PDF tidak valid.");
        }
        if (snapshot?.format !== SNAPSHOT_FORMAT || snapshot.version !== SNAPSHOT_VERSION) {
            throw new PdfImportError("Versi data formulir di dalam PDF tidak didukung.");
        }
        if (snapshot.docType !== "ump" && snapshot.docType !== "realisasi") {
            throw new PdfImportError("Tab dokumen di dalam PDF tidak valid.");
        }
        return { source: "snapshot", docType: snapshot.docType, state: snapshot.state };
    }

    function transformBounds([a, b, c, d, e, f], [x1, y1, x2, y2], view) {
        const points = [[x1, y1], [x2, y1], [x1, y2], [x2, y2]].map(([x, y]) => [
            (a * x + c * y + e - view[0]) * POINT_TO_MM,
            (view[3] - b * x - d * y - f) * POINT_TO_MM
        ]);
        return {
            left: Math.min(...points.map(point => point[0])), right: Math.max(...points.map(point => point[0])),
            top: Math.min(...points.map(point => point[1])), bottom: Math.max(...points.map(point => point[1]))
        };
    }

    async function inspectPage(page, reader) {
        const { OPS, Util } = reader;
        const [content, operations] = await Promise.all([page.getTextContent(), page.getOperatorList()]);
        const texts = content.items.filter(item => item.str?.trim()).map(item => ({
            text: item.str.trim(), x: (item.transform[4] - page.view[0]) * POINT_TO_MM,
            y: (page.view[3] - item.transform[5]) * POINT_TO_MM, width: item.width * POINT_TO_MM,
            page: page.pageNumber
        }));
        const lines = [];
        const images = [];
        const matrixStack = [];
        let matrix = IDENTITY;
        const addImage = (data, transform = matrix) => {
            images.push({ data, ...transformBounds(transform, [0, 0, 1, 1], page.view) });
        };

        for (let index = 0; index < operations.fnArray.length; index += 1) {
            const fn = operations.fnArray[index];
            const args = operations.argsArray[index];
            if (fn === OPS.save) matrixStack.push(matrix);
            else if (fn === OPS.restore) matrix = matrixStack.pop() || IDENTITY;
            else if (fn === OPS.transform) matrix = Util.transform(matrix, args);
            else if (fn === OPS.constructPath && args[0] === OPS.stroke && args[2]) {
                const bounds = transformBounds(matrix, args[2], page.view);
                if (bounds.bottom - bounds.top < EPSILON) lines.push(bounds);
            } else if (fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject) {
                addImage(args[0]);
            } else if (fn === OPS.paintImageXObjectRepeat) {
                const [id, sx, sy, positions] = args;
                for (let i = 0; i < positions.length; i += 2) {
                    addImage(id, Util.transform(matrix, [sx, 0, 0, sy, positions[i], positions[i + 1]]));
                }
            }
        }
        return { page, texts, lines, images };
    }

    function positionOrder(a, b) {
        return a.page - b.page || a.y - b.y || a.x - b.x;
    }

    function sameLine(a, b) {
        return a.page === b.page && Math.abs(a.y - b.y) < EPSILON;
    }

    function joined(texts, separator = " ") {
        return [...texts].sort(positionOrder).map(item => item.text).join(separator);
    }

    function parseAmount(text) {
        const value = text.replace(/^\$\s*/, "").replace(/\s/g, "");
        if (!value) return "";
        if (!/^-?(?:\d+|\d{1,3}(?:\.\d{3})+)(?:,\d+)?$/.test(value)) {
            throw new PdfImportError("Ada nominal biaya di PDF yang tidak bisa dibaca dengan aman.");
        }
        const amount = Number(value.replace(/\./g, "").replace(",", "."));
        if (!Number.isFinite(amount) || Math.abs(amount) > Number.MAX_SAFE_INTEGER) {
            throw new PdfImportError("Ada nominal biaya di PDF yang tidak valid.");
        }
        return amount;
    }

    function costAmounts(texts) {
        return {
            rp: parseAmount(joined(texts.filter(item => item.x >= RP_START - EPSILON && item.x < USD_START - EPSILON))),
            usd: parseAmount(joined(texts.filter(item => item.x >= USD_START - EPSILON)))
        };
    }

    function readCostTable(pages) {
        const costs = [];
        let firstHeader;
        let total;
        let nextNumber = 1;
        for (const page of pages) {
            const number = page.texts.find(item => item.x < NUMBER_END && /^no\.$/i.test(item.text));
            if (!number) continue;
            const heading = page.texts.find(item => sameLine(item, number) && /^description$/i.test(item.text));
            if (!heading || total) throw new PdfImportError("Tabel biaya pada PDF tidak dikenali.");
            const footerCenter = (MARGIN + RP_START) / 2;
            total = page.texts.find(item => item.y > heading.y && /^(?:grand )?total$/i.test(item.text)
                && Math.abs(item.x + item.width / 2 - footerCenter) < 2);
            const edges = page.lines
                .filter(line => Math.abs(line.left - MARGIN) < EPSILON && Math.abs(line.right - TABLE_RIGHT) < EPSILON)
                .map(line => line.top)
                .sort((a, b) => a - b).filter((y, index, ys) => index === 0 || y - ys[index - 1] > EPSILON);
            const firstBorder = edges.findIndex(y => y > heading.y);
            const borders = edges.slice(firstBorder).filter(y => !total || y < total.y);
            if (firstBorder < 1 || !borders.length) throw new PdfImportError("Baris biaya pada PDF tidak bisa dipisahkan.");
            // Older tables have a two-line amount heading above the No./Description baseline.
            firstHeader ||= { ...number, y: edges[firstBorder - 1] };

            for (let i = 1; i < borders.length; i += 1) {
                const row = page.texts.filter(item => item.y > borders[i - 1] && item.y < borders[i]);
                const rowNumber = joined(row.filter(item => item.x < NUMBER_END - EPSILON));
                if (rowNumber && rowNumber !== String(nextNumber++)) {
                    throw new PdfImportError("Urutan item biaya pada PDF tidak bisa dipastikan.");
                }
                costs.push({
                    type: rowNumber ? "item" : "sub",
                    description: joined(row.filter(item => item.x >= NUMBER_END - EPSILON && item.x < RP_START - EPSILON)),
                    ...costAmounts(row)
                });
            }
        }
        if (!firstHeader || !total) throw new PdfImportError("Tabel atau total biaya Travel Expense tidak ditemukan.");

        const printed = costAmounts(pages[total.page - 1].texts.filter(item => sameLine(item, total)));
        for (const currency of ["rp", "usd"]) {
            const rowAmounts = costs.map(row => row[currency]).filter(amount => amount !== "");
            const sum = rowAmounts.reduce((amount, value) => amount + value, 0);
            const printedAmount = printed[currency];
            if ((currency === "rp" && printedAmount === "") || (currency === "usd" && rowAmounts.length && printedAmount === "")
                || Math.abs(sum - (printedAmount || 0)) > .0005) {
                throw new PdfImportError("Jumlah item tidak cocok dengan total biaya pada PDF. Dokumen tidak dimuat.");
            }
        }
        return { costs, firstHeader, total };
    }

    function datesIn(text) {
        return Array.from(text.matchAll(DATE_PATTERN), ([, day, month, year]) => {
            const monthNumber = MONTHS.findIndex(name => name.toLowerCase() === month.toLowerCase()) + 1;
            const iso = `${year}-${String(monthNumber).padStart(2, "0")}-${day.padStart(2, "0")}`;
            const date = new Date(iso);
            return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== iso ? "" : iso;
        });
    }

    function readInfo(texts, title, firstHeader, warnings) {
        const fields = {};
        const unreadableRequiredKeys = [];
        let last = title;
        const anchors = INFO_FIELDS.map(([label]) => {
            const item = texts.find(candidate => candidate.text.toUpperCase() === label
                && Math.abs(candidate.x - MARGIN) < EPSILON && positionOrder(candidate, last) > 0
                && positionOrder(candidate, firstHeader) < 0);
            if (!item) throw new PdfImportError("Kolom informasi dokumen Travel Expense tidak dikenali.");
            last = item;
            return item;
        });

        INFO_FIELDS.forEach(([, key], index) => {
            const start = anchors[index];
            const end = anchors[index + 1] || firstHeader;
            fields[key] = joined(texts.filter(item => item.page === start.page && item.x > 64
                && item.y >= start.y - EPSILON && (item.page !== end.page || item.y < end.y - EPSILON)));
        });

        const duration = /^(\d+)\s+(hari|bulan|tahun)$/i.exec(fields.projectDuration);
        if (!duration && fields.projectDuration) warnings.push("Durasi Proyek perlu diisi ulang.");
        fields.projectDurationCount = duration?.[1] || "";
        fields.projectDurationUnit = duration?.[2].toLowerCase() || "hari";
        delete fields.projectDuration;

        const period = datesIn(fields.submissionPeriod);
        if (period.length === 2 && period.every(Boolean) && period[0] <= period[1]) {
            [fields.submissionStartDate, fields.submissionEndDate] = period;
        } else if (fields.submissionPeriod) {
            warnings.push("Periode Pengajuan perlu diisi ulang.");
            unreadableRequiredKeys.push("submissionStartDate", "submissionEndDate");
        }
        delete fields.submissionPeriod;

        fields.companyName = joined(texts.filter(item => item.page === 1 && Math.abs(item.x - MARGIN) < EPSILON
            && item.y < title.y - EPSILON));
        const dateText = joined(texts.filter(item => item.page === 1 && item.x > 120 && item.y < title.y - EPSILON))
            .replace(/^tanggal\b\s*:?\s*/i, "");
        const date = datesIn(dateText)[0] || "";
        if (dateText && !date) {
            warnings.push("Tanggal dokumen perlu diisi ulang.");
            unreadableRequiredKeys.push("docDate");
        }
        return { fields, date, unreadableRequiredKeys };
    }

    function readSignatureSlots(pages, after) {
        const texts = pages.flatMap(page => page.texts);
        const roles = SIGNATURES.map(([label, nameKey, imageKey], index) => {
            const expectedCenter = [38, 105, 172][index];
            const slot = texts.find(item => item.text.toUpperCase() === label && positionOrder(item, after) > 0
                && Math.abs(item.x + item.width / 2 - expectedCenter) < 3);
            return slot ? { ...slot, nameKey, imageKey, label, center: slot.x + slot.width / 2 } : null;
        });
        if (roles.some(role => !role || !sameLine(role, roles[0]))) {
            throw new PdfImportError("Bagian tanda tangan pada PDF Travel Expense tidak dikenali.");
        }
        return roles.map(role => {
            const { page, center, y } = role;
            const line = pages[page - 1].lines.find(item => item.top > y + 12 && item.top < y + 36
                && item.right - item.left > 30 && item.right - item.left < 48
                && Math.abs((item.left + item.right) / 2 - center) < 2);
            if (!line) throw new PdfImportError("Kolom tanda tangan pada PDF tidak bisa dipastikan.");
            return { ...role, lineY: line.top };
        });
    }

    function readImageObject(page, data) {
        if (typeof data !== "string") return Promise.resolve(data);
        const cache = data.startsWith("g_") ? page.commonObjs : page.objs;
        return new Promise(resolve => {
            const timeout = setTimeout(() => resolve(null), 3000);
            cache.get(data, image => {
                clearTimeout(timeout);
                resolve(image);
            });
        });
    }

    function imageToPng(image, imageKind) {
        const { width, height, kind, data, bitmap } = image || {};
        if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0
            || width * height > MAX_IMAGE_PIXELS) return "";
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext("2d");
        if (!context) return "";
        if (bitmap) context.drawImage(bitmap, 0, 0);
        else {
            const pixels = context.createImageData(width, height);
            const rgba = pixels.data;
            const stride = Math.ceil(width / 8);
            if (kind === imageKind.RGBA_32BPP && data?.length === rgba.length) rgba.set(data);
            else if (kind === imageKind.RGB_24BPP && data?.length === width * height * 3) {
                for (let i = 0, j = 0; i < data.length; i += 3, j += 4) {
                    rgba[j] = data[i]; rgba[j + 1] = data[i + 1]; rgba[j + 2] = data[i + 2]; rgba[j + 3] = 255;
                }
            } else if (kind === imageKind.GRAYSCALE_1BPP && data?.length === stride * height) {
                for (let y = 0; y < height; y += 1) {
                    for (let x = 0; x < width; x += 1) {
                        const color = data[y * stride + (x >> 3)] & (128 >> (x & 7)) ? 255 : 0;
                        const i = (y * width + x) * 4;
                        rgba[i] = rgba[i + 1] = rgba[i + 2] = color;
                        rgba[i + 3] = 255;
                    }
                }
            } else return "";
            context.putImageData(pixels, 0, 0);
        }
        return canvas.toDataURL("image/png");
    }

    async function readLegacyImages(pages, title, signatures, reader, warnings) {
        const first = pages[0];
        const signPage = pages[signatures[0].page - 1];
        const headerImages = first.images.filter(image => image.top < title.y - 4 && image.left < 122);
        const signatureImages = signPage.images.filter(image => image.top < signatures[0].lineY
            && image.bottom > signatures[0].y + 2);
        const slots = [{
            key: "companyLogo", label: "Logo perusahaan", page: first.page,
            candidates: headerImages.filter(image => Math.abs(image.left - MARGIN) < 2 && image.top >= 4
                && image.right < 123 && image.bottom <= title.y - 3)
        }, ...signatures.map(role => ({
            key: role.imageKey, label: role.label.replace(/\s*:\s*$/, ""), page: signPage.page,
            candidates: signatureImages.filter(image => Math.abs((image.left + image.right) / 2 - role.center) < 2
                && image.top >= role.y + 2 && image.bottom < role.lineY && image.right - image.left <= 41)
        }))];

        const usedImages = new Set(slots.flatMap(slot => slot.candidates));
        if (headerImages.some(image => !usedImages.has(image))) warnings.push("Ada gambar header yang tidak bisa dipastikan sebagai logo.");
        if (signatureImages.some(image => !usedImages.has(image))) warnings.push("Ada gambar tanda tangan yang posisinya tidak bisa dipastikan.");

        const entries = await Promise.all(slots.map(async ({ key, label, page, candidates }) => {
            if (!candidates.length) return [key, ""];
            if (candidates.length === 1) {
                try {
                    const image = await readImageObject(page, candidates[0].data);
                    const dataUrl = imageToPng(image, reader.ImageKind);
                    if (dataUrl) return [key, dataUrl];
                } catch {
                    // A missing image never blocks verified text or amounts.
                }
            }
            warnings.push(`Gambar ${label} tidak bisa dipulihkan.`);
            return [key, ""];
        }));
        return Object.fromEntries(entries);
    }

    async function readLegacy(pdf, reader) {
        const pages = [];
        for (let number = 1; number <= pdf.numPages; number += 1) {
            const page = await pdf.getPage(number);
            const [x1, y1, x2, y2] = page.view;
            if (page.rotate !== 0 || Math.abs((x2 - x1) * POINT_TO_MM - 210) > 1
                || Math.abs((y2 - y1) * POINT_TO_MM - 297) > 1) {
                throw new PdfImportError("Ukuran halaman bukan format PDF Travel Expense.");
            }
            pages.push(await inspectPage(page, reader));
        }

        const allTexts = pages.flatMap(page => page.texts);
        if (!allTexts.length) throw new PdfImportError("PDF berupa gambar tidak didukung. Pilih PDF Travel Expense dengan teks yang bisa diseleksi.");
        const title = pages[0]?.texts.find(item => /^(?:UANG MUKA|BIAYA) PERJALANAN$/i.test(item.text)
            && item.y < 60 && Math.abs(item.x + item.width / 2 - 105) < 3);
        if (!title || !allTexts.some(item => FOOTER.test(item.text) && item.y > 278 && !/^page /i.test(item.text))) {
            throw new PdfImportError("Template PDF Travel Expense tidak dikenali.");
        }
        const docType = title.text.toUpperCase() === "BIAYA PERJALANAN" ? "realisasi" : "ump";
        const texts = allTexts.filter(item => !(item.y > 278 && FOOTER.test(item.text)));
        const warnings = [];
        const { costs, firstHeader, total } = readCostTable(pages);
        const info = readInfo(texts, title, firstHeader, warnings);
        const signatures = readSignatureSlots(pages, total);
        const receipt = docType === "realisasi" ? texts.find(item => item.text.toUpperCase() === "RECEIPT"
            && Math.abs(item.x - MARGIN) < EPSILON && positionOrder(item, total) > 0
            && positionOrder(item, signatures[0]) < 0) : null;
        if (docType === "realisasi" && !receipt) throw new PdfImportError("Ringkasan Realisasi pada PDF tidak dikenali.");
        const endOfNotes = receipt || signatures[0];
        const note = texts.find(item => /^note\s*:/i.test(item.text) && Math.abs(item.x - MARGIN) < EPSILON
            && positionOrder(item, total) > 0 && positionOrder(item, endOfNotes) < 0);
        const noteText = note ? joined(texts.filter(item => Math.abs(item.x - MARGIN) < EPSILON
            && positionOrder(item, note) > 0 && positionOrder(item, endOfNotes) < 0), "\n") : "";
        const names = Object.fromEntries(signatures.map(role => [role.nameKey, joined(texts.filter(item => (
            item.page === role.page && item.y > role.lineY && item.y < role.lineY + 16
            && Math.abs(item.x + item.width / 2 - role.center) < 3
        )))]));
        const images = await readLegacyImages(pages, title, signatures, reader, warnings);
        const receiptTexts = receipt ? texts.filter(item => sameLine(item, receipt)) : [];
        const receiptTotals = receipt ? {
            rp: parseAmount(joined(receiptTexts.filter(item => item.x > 61 && item.x < 103))),
            usd: parseAmount(joined(receiptTexts.filter(item => item.x >= USD_START)))
        } : null;
        return { source: "legacy", docType, ...info, costs, noteText, names, images, receiptTotals, warnings };
    }

    async function readDocument(pdf, reader) {
        const { metadata } = await pdf.getMetadata();
        return readSnapshot(metadata) || await readLegacy(pdf, reader);
    }

    async function readFile(file) {
        if (file.size > MAX_FILE_BYTES) throw new PdfImportError("Ukuran PDF melebihi 32 MB.");
        let bytes;
        try {
            bytes = new Uint8Array(await file.arrayBuffer());
        } catch {
            throw new PdfImportError("File PDF tidak bisa dibaca dari perangkat ini.");
        }
        if (String.fromCharCode(...bytes.subarray(0, 5)) !== "%PDF-") {
            throw new PdfImportError("File yang dipilih bukan PDF yang valid.");
        }
        const reader = await loadReader();
        const task = reader.getDocument({
            data: bytes, stopAtErrors: true, enableXfa: false,
            standardFontDataUrl: `${PDF_JS_BASE}/standard_fonts/`, disableFontFace: true,
            isOffscreenCanvasSupported: false, isImageDecoderSupported: false, useWasm: false,
            maxImageSize: MAX_IMAGE_PIXELS
        });
        try {
            return await readDocument(await task.promise, reader);
        } catch (error) {
            if (error instanceof PdfImportError) throw error;
            if (error.name === "PasswordException") throw new PdfImportError("PDF terkunci dan tidak dapat dibuka.");
            throw new PdfImportError("PDF tidak bisa dibaca. Pastikan file tidak rusak dan berasal dari Travel Expense.");
        } finally {
            await task.destroy().catch(() => {});
        }
    }

    return { attachSnapshot, readDocument, readFile };
})();
