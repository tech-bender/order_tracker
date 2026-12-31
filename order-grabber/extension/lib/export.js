// Exports kept orders:
//   json        - the importer's shape (Walmart_Orders.json style)
//   csv-orders  - one row per order (totals you can add up)
//   csv-items   - one row per item, linked to its order by order number
//   xlsx        - one workbook with an Orders sheet and an Items sheet
// The .xlsx writer is self-contained (uncompressed zip), so no third-party library is needed.
globalThis.OG_EXPORT = (() => {
  const U = globalThis.OG_UTIL;
  const c2d = (c) => c / 100;

  const ORDER_HEADERS = ['Store', 'Channel', 'Order number', 'Order date', 'Items total', 'Tax', 'Shipping', 'Bag fee',
    'Other fees', 'Tip', 'Discounts', 'Order total', 'Payment', 'Adds up', 'Problem'];
  const ITEM_HEADERS = ['Store', 'Channel', 'Order number', 'Order date', 'Item id', 'Item', 'Quantity', 'Line price'];
  // Column kinds: t = text, i = identifier (text; CSV keeps it as text), d = date, $ = money, n = number
  const ORDER_KINDS = ['t', 't', 'i', 'd', '$', '$', '$', '$', '$', '$', '$', '$', 't', 't', 't'];
  const ITEM_KINDS = ['t', 't', 'i', 'd', 'i', 't', 'n', '$'];

  const newestFirst = (orders) => [...orders].sort((a, b) => U.isoDay(b.orderDate).localeCompare(U.isoDay(a.orderDate)));

  // Quantity 0 stays 0; only a missing/non-numeric quantity falls back to 1.
  const qtyOf = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? 1 : Number(v));
  const orderRows = (orders) => newestFirst(orders).map((o) => {
    const items = (o.items ?? []).reduce((a, i) => a + U.parseCents(i.price), 0);
    const r = U.reconcile(o);
    return [o.store, o.channel ?? 'online', String(o.orderNumber), U.isoDay(o.orderDate), c2d(items), c2d(U.parseCents(o.tax)),
      c2d(U.parseCents(o.deliveryCharges)), c2d(U.parseCents(o.bagFee)), c2d(U.parseCents(o.otherFees)), c2d(U.parseCents(o.tip)),
      c2d(U.parseCents(o.discounts)), c2d(U.parseCents(o.orderTotal)), o.paymentSplit ?? '', r.ok ? 'yes' : 'NO', r.problems.join('; ')];
  });
  const itemRows = (orders) => newestFirst(orders).flatMap((o) => (o.items ?? []).map((i) => [
    o.store, o.channel ?? 'online', String(o.orderNumber), U.isoDay(o.orderDate), String(i.usItemId ?? ''),
    U.decodeEntities(i.productName), qtyOf(i.quantity), c2d(U.parseCents(i.price)),
  ]));

  // ---- CSV ----
  // Text that a spreadsheet would treat as a formula (= + - @, tab, CR) gets a leading apostrophe.
  // Numbers are written as numbers, so negative amounts stay numeric.
  const csvCell = (v) => {
    if (typeof v === 'number') return String(v);
    let s = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  // IDs (order numbers, item ids) use the SAME apostrophe method as the formula guard: besides
  // formula characters, an ID that starts with a digit also gets the leading apostrophe, so a
  // spreadsheet keeps it as text (no lost leading zeros, no 9.12E+11, no date guessing).
  const csvId = (v) => {
    const s = String(v ?? '');
    return csvCell(/^[0-9]/.test(s) ? `'${s}` : s);
  };
  const csv = (headers, kinds, rows) => [headers.map(csvCell).join(','),
    ...rows.map((r) => r.map((v, ci) => (kinds[ci] === 'i' ? csvId(v) : csvCell(v))).join(','))].join('\r\n') + '\r\n';
  const toOrdersCSV = (orders) => csv(ORDER_HEADERS, ORDER_KINDS, orderRows(orders));
  const toItemsCSV = (orders) => csv(ITEM_HEADERS, ITEM_KINDS, itemRows(orders));

  // Selection helpers (dashboard). keyOf = "store:channel:orderNumber".
  // pruneSelection removes picked keys that no longer exist; returns how many were removed.
  const pruneSelection = (picked, existingKeys) => {
    let n = 0;
    for (const k of [...picked]) if (!existingKeys.has(k)) { picked.delete(k); n++; }
    return n;
  };
  // Picked orders that exist but are not in the visible list (still exported by "Export selected").
  const hiddenPickedCount = (picked, visibleKeys) => [...picked].filter((k) => !visibleKeys.has(k)).length;

  // ---- XLSX (Office Open XML in a stored zip) ----
  const MAX_CELL = 32767;
  const MAX_ROWS = 1048576;
  // Keep only characters XML 1.0 allows (drops control characters, lone surrogates, U+FFFE/FFFF),
  // protect literal "_xHHHH_" (Excel would read it as an escape), cap the cell length.
  const xmlText = (v) => String(v)
    .replace(/[^\t\n\r -퟿-�\u{10000}-\u{10FFFF}]/gu, '')
    .replace(/_(x[0-9A-Fa-f]{4}_)/g, '_x005F_$1')
    .slice(0, MAX_CELL)
    .replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
  const colName = (i) => { let s = ''; i++; while (i) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; };
  // "2026-09-09" -> Excel serial day number (days since 1899-12-30)
  const serial = (iso) => (Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) - Date.UTC(1899, 11, 30)) / 86400000;
  // Styles (see styles.xml): 0 default, 1 money, 2 bold header, 3 date
  const sheetXml = (headers, kinds, rows) => {
    if (rows.length + 1 > MAX_ROWS) throw new Error(`too many rows for one Excel sheet (${rows.length}); export a shorter date range`);
    const out = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetData>'];
    [headers, ...rows].forEach((r, ri) => {
      const cells = r.map((v, ci) => {
        const ref = `${colName(ci)}${ri + 1}`;
        if (ri === 0) return `<c r="${ref}" t="inlineStr" s="2"><is><t>${xmlText(v)}</t></is></c>`;
        const k = kinds[ci];
        if ((k === '$' || k === 'n') && typeof v === 'number' && Number.isFinite(v)) return `<c r="${ref}"${k === '$' ? ' s="1"' : ''}><v>${v}</v></c>`;
        if (k === 'd' && U.isRealDay(v)) return `<c r="${ref}" s="3"><v>${serial(v)}</v></c>`;
        if (v === '' || v == null) return '';
        return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlText(v)}</t></is></c>`;
      });
      out.push(`<row r="${ri + 1}">${cells.join('')}</row>`);
    });
    out.push('</sheetData></worksheet>');
    return out.join('');
  };

  const X = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const FILES = (s1, s2) => ({
    '[Content_Types].xml': `${X}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`,
    '_rels/.rels': `${X}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `${X}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Orders" sheetId="1" r:id="rId1"/><sheet name="Items" sheetId="2" r:id="rId2"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `${X}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    'xl/styles.xml': `${X}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="2"><numFmt numFmtId="164" formatCode="&quot;$&quot;#,##0.00;\\-&quot;$&quot;#,##0.00"/><numFmt numFmtId="165" formatCode="yyyy\\-mm\\-dd"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
    'xl/worksheets/sheet1.xml': s1,
    'xl/worksheets/sheet2.xml': s2,
  });

  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
    return t;
  })();
  const crc32 = (b) => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

  // Minimal zip writer (method 0 = stored). Plain zip has 32-bit sizes/offsets: refuse anything
  // that would not fit instead of writing a corrupt file.
  const LIMIT = 0xffffffff;
  const zip = (files) => {
    const enc = new TextEncoder();
    const parts = [];
    const central = [];
    let offset = 0;
    const names = Object.keys(files);
    for (const name of names) {
      const nameB = enc.encode(name);
      const data = enc.encode(files[name]);
      if (data.length >= LIMIT || offset + 30 + nameB.length + data.length >= LIMIT) throw new Error('export is too large for one Excel file; export a shorter date range');
      const crc = crc32(data);
      const local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true); local.setUint16(6, 0x0800, true); local.setUint16(8, 0, true);
      local.setUint32(14, crc, true); local.setUint32(18, data.length, true); local.setUint32(22, data.length, true);
      local.setUint16(26, nameB.length, true);
      parts.push(new Uint8Array(local.buffer), nameB, data);
      const cen = new DataView(new ArrayBuffer(46));
      cen.setUint32(0, 0x02014b50, true); cen.setUint16(4, 20, true); cen.setUint16(6, 20, true); cen.setUint16(8, 0x0800, true);
      cen.setUint32(16, crc, true); cen.setUint32(20, data.length, true); cen.setUint32(24, data.length, true);
      cen.setUint16(28, nameB.length, true); cen.setUint32(42, offset, true);
      central.push(new Uint8Array(cen.buffer), nameB);
      offset += 30 + nameB.length + data.length;
    }
    const cenSize = central.reduce((a, p) => a + p.length, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, names.length, true); end.setUint16(10, names.length, true);
    end.setUint32(12, cenSize, true); end.setUint32(16, offset, true);
    const all = [...parts, ...central, new Uint8Array(end.buffer)];
    const out = new Uint8Array(all.reduce((a, p) => a + p.length, 0));
    let pos = 0;
    for (const p of all) { out.set(p, pos); pos += p.length; }
    return out;
  };

  const toXLSX = (orders) => zip(FILES(
    sheetXml(ORDER_HEADERS, ORDER_KINDS, orderRows(orders)),
    sheetXml(ITEM_HEADERS, ITEM_KINDS, itemRows(orders)),
  ));

  // JSON in the shape the Actual importer reads.
  const toJSON = (orders) => JSON.stringify(newestFirst(orders), null, 2);

  // Start a download from an extension page. Throws if the file cannot be built.
  const download = (name, data, mime) => {
    const url = URL.createObjectURL(new Blob([data], { type: mime }));
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };
  const FORMATS = {
    json: { label: 'JSON (for the Actual importer)', build: toJSON, ext: 'json', mime: 'application/json' },
    xlsx: { label: 'Excel (Orders and Items sheets)', build: toXLSX, ext: 'xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
    'csv-orders': { label: 'CSV, one row per order', build: toOrdersCSV, ext: 'csv', mime: 'text/csv', suffix: '_Orders' },
    'csv-items': { label: 'CSV, one row per item', build: toItemsCSV, ext: 'csv', mime: 'text/csv', suffix: '_Items' },
  };
  const save = (orders, format, label) => {
    const f = FORMATS[format];
    if (!f) throw new Error(`unknown format ${format}`);
    const data = f.build(orders);
    const stamp = U.localDay();
    const name = format === 'json' ? `${label}_Orders.json` : `${label}${f.suffix ?? '_Orders'}_${stamp}.${f.ext}`;
    download(name, data, f.mime);
    return name;
  };

  return { orderRows, itemRows, toOrdersCSV, toItemsCSV, toXLSX, toJSON, save, csvId, pruneSelection, hiddenPickedCount, FORMATS, ORDER_HEADERS, ITEM_HEADERS, xmlText, csvCell };
})();
