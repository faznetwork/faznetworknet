"use strict";

// ---------------------------------------------------------------------------
// ONE layout for every PDF in the system (customer invoice, customer receipt,
// SaaS platform invoice/receipt). Stripe-style stacked header:
//
//   left column (single vertical stack)        right column
//   [logo, only when configured]               RECEIPT / INVOICE
//   Company name                               accent rule
//   Address / Helpline / Email / BIN           DOCUMENT #  + wrapped value
//                                              ISSUE DATE  + value
//                                              PAYMENT DATE/DUE + value
//                                              [ PAID | UNPAID badge ]
//
// Every text block is measured with pdfkit's heightOfString() at the exact
// width/font/size it is drawn with, and a dynamic y cursor is advanced by that
// measured height. A long Receipt # / Invoice # wraps cleanly and pushes the
// dates and status badge down instead of overlapping them.
// ---------------------------------------------------------------------------

const LAYOUT = Object.freeze({
  left: 48,
  right: 547,
  top: 44,
  contentWidth: 499,
  leftColumnX: 48,
  leftColumnWidth: 250,
  rightColumnX: 330,
  rightColumnWidth: 217,
  logoMaxWidth: 160,
  logoMaxHeight: 52,
  bodyBottom: 730,
  footerY: 762
});

const COLOR = Object.freeze({
  ink: "#0f172a",
  body: "#334155",
  muted: "#64748b",
  faint: "#94a3b8",
  blue: "#2563eb",
  line: "#e2e8f0",
  headerBg: "#f1f5f9",
  totalBg: "#f8fafc",
  paid: "#15803d",
  paidBg: "#dcfce7",
  unpaid: "#b91c1c",
  unpaidBg: "#fee2e2"
});

const FONT = Object.freeze({ regular: "Helvetica", bold: "Helvetica-Bold" });

function makeBox(doc, text, x, y, width, style) {
  const value = String(text == null ? "" : text);
  doc.font(style.font || FONT.regular).fontSize(style.size || 10);
  const align = style.align || "left";
  const height = value ? doc.heightOfString(value, { width, align }) : 0;
  return {
    text: value,
    x, y, width, height,
    font: style.font || FONT.regular,
    size: style.size || 10,
    color: style.color || COLOR.ink,
    align,
    kind: style.kind || "text"
  };
}

function drawBox(doc, box) {
  if (!box || !box.text) return box;
  doc.fillColor(box.color).font(box.font).fontSize(box.size);
  doc.text(box.text, box.x, box.y, { width: box.width, align: box.align });
  return box;
}

function fittedNameSize(doc, name, width) {
  let size = 19;
  while (size > 12) {
    doc.font(FONT.bold).fontSize(size);
    if (doc.widthOfString(name) <= width) break;
    size -= 1;
  }
  return size;
}

function brandDetailLines(brand) {
  const lines = [];
  if (brand.office_address) lines.push(brand.office_address);
  const contact = [];
  if (brand.support_phone) contact.push(`Helpline: ${brand.support_phone}`);
  if (brand.support_email) contact.push(`Email: ${brand.support_email}`);
  if (contact.length) lines.push(contact.join("   "));
  if (brand.btrc_license_number) lines.push(`BTRC License: ${brand.btrc_license_number}`);
  if (brand.vat_registration_number) lines.push(`VAT / BIN: ${brand.vat_registration_number}`);
  return lines;
}

/**
 * Compute the geometry of the whole header using the real pdfkit font metrics.
 * Returned boxes are exactly what renderBrandedDocument draws, so a geometry
 * assertion on these boxes is an assertion on the rendered PDF.
 */
function computeHeaderLayout(doc, { brand = {}, doc: info = {}, logoHeight = 0 } = {}) {
  const left = [];
  const right = [];

  // --- Left column: one left-aligned vertical stack -----------------------
  let leftY = LAYOUT.top;
  if (logoHeight > 0) leftY += logoHeight + 12;

  const companyName = String(brand.company_name || "").trim();
  const nameBox = makeBox(doc, companyName, LAYOUT.leftColumnX, leftY, LAYOUT.leftColumnWidth, {
    font: FONT.bold, size: fittedNameSize(doc, companyName, LAYOUT.leftColumnWidth), color: COLOR.ink, kind: "company"
  });
  left.push(nameBox);
  leftY = nameBox.y + nameBox.height + 7;

  for (const line of brandDetailLines(brand)) {
    const box = makeBox(doc, line, LAYOUT.leftColumnX, leftY, LAYOUT.leftColumnWidth, {
      font: FONT.regular, size: 9, color: COLOR.body, kind: "brand-detail"
    });
    left.push(box);
    leftY = box.y + box.height + 3;
  }

  // --- Right column: document type + measured metadata --------------------
  let rightY = LAYOUT.top;
  const titleBox = makeBox(doc, String(info.title || "").toUpperCase(), LAYOUT.rightColumnX, rightY, LAYOUT.rightColumnWidth, {
    font: FONT.bold, size: 21, color: COLOR.blue, align: "right", kind: "title"
  });
  right.push(titleBox);
  rightY = titleBox.y + titleBox.height + 8;
  const accentY = rightY;
  rightY += 8;

  const rows = [
    { label: info.numberLabel || "Document #", value: info.number || "", kind: "number" },
    ...(Array.isArray(info.meta) ? info.meta : []).map((row) => ({ label: row.label, value: row.value, kind: "meta" }))
  ];
  for (const row of rows) {
    if (!String(row.label || "").trim() && !String(row.value || "").trim()) continue;
    const labelBox = makeBox(doc, String(row.label || "").toUpperCase(), LAYOUT.rightColumnX, rightY, LAYOUT.rightColumnWidth, {
      font: FONT.bold, size: 7.5, color: COLOR.muted, align: "right", kind: "meta-label"
    });
    right.push(labelBox);
    rightY = labelBox.y + labelBox.height + 2;

    // heightOfString() accounts for every wrapped line of a very long ID.
    // The value is drawn at this measured height, then the cursor moves on.
    const valueBox = makeBox(doc, row.value, LAYOUT.rightColumnX, rightY, LAYOUT.rightColumnWidth, {
      font: FONT.regular, size: 9.5, color: COLOR.ink, align: "right", kind: row.kind
    });
    right.push(valueBox);
    rightY = valueBox.y + valueBox.height + 7;
  }

  const status = String(info.status || "").toUpperCase();
  const badge = { kind: "status", text: status };
  if (status) {
    doc.font(FONT.bold).fontSize(9);
    const badgeWidth = Math.min(LAYOUT.rightColumnWidth, Math.max(72, doc.widthOfString(status) + 30));
    badge.x = LAYOUT.right - badgeWidth;
    badge.y = rightY + 1;
    badge.width = badgeWidth;
    badge.height = 21;
  } else {
    badge.x = LAYOUT.right; badge.y = rightY; badge.width = 0; badge.height = 0;
  }

  const leftBottomY = left.length ? left[left.length - 1].y + left[left.length - 1].height : LAYOUT.top;
  const rightBottomY = badge.y + badge.height;
  const dividerY = Math.max(leftBottomY, rightBottomY) + 18;
  return { left, right, badge, accentY, dividerY, leftBottomY, rightBottomY, logoHeight };
}

function openLogo(doc, logoBuffer) {
  if (!logoBuffer) return null;
  try {
    const image = doc.openImage(logoBuffer);
    const width = Number(image.width), height = Number(image.height);
    if (!(width > 0) || !(height > 0)) return null;
    // Scale down only: never blow a small logo up into a blurry block.
    const scale = Math.min(1, LAYOUT.logoMaxWidth / width, LAYOUT.logoMaxHeight / height);
    return { image, width: width * scale, height: height * scale };
  } catch (_) {
    return null;
  }
}

function makeCursor(doc, startY) {
  return {
    y: startY,
    ensure(needed) {
      if (this.y + needed > LAYOUT.bodyBottom) {
        doc.addPage();
        this.y = LAYOUT.top;
      }
      return this.y;
    },
    advance(amount) { this.y += amount; }
  };
}

// Draw a group of cells that share one baseline, then advance by the tallest.
function addRow(doc, cursor, cells, gap = 4) {
  const boxes = cells.map((cell) => makeBox(doc, cell.text, cell.x, 0, cell.width, cell.style));
  const height = Math.max(0, ...boxes.map((box) => box.height));
  cursor.ensure(height + gap);
  boxes.forEach((box, i) => {
    box.y = cursor.y;
    if (cells[i].background) {
      doc.rect(cells[i].background.x, cursor.y - 4, cells[i].background.width, height + 8).fill(cells[i].background.color);
    }
    drawBox(doc, box);
  });
  cursor.advance(height + gap);
  return boxes;
}

function renderBillTo(doc, cursor, billTo) {
  const block = billTo || {};
  const heading = makeBox(doc, block.heading || "BILL TO", LAYOUT.left, cursor.y, 300, {
    font: FONT.bold, size: 8.5, color: COLOR.muted
  });
  drawBox(doc, heading);
  cursor.advance(heading.height + 6);

  const name = makeBox(doc, block.name || "Subscriber", LAYOUT.left, cursor.y, 320, {
    font: FONT.bold, size: 12, color: COLOR.ink
  });
  drawBox(doc, name);
  cursor.advance(name.height + 6);

  for (const line of (Array.isArray(block.lines) ? block.lines : []).filter((v) => String(v || "").trim())) {
    addRow(doc, cursor, [{ text: line, x: LAYOUT.left, width: 340, style: { font: FONT.regular, size: 9.5, color: COLOR.body } }], 3);
  }
  cursor.advance(6);
}

function renderItemsTable(doc, cursor, info) {
  const items = Array.isArray(info.items) && info.items.length
    ? info.items
    : [{ description: "Service", cycle: "", amount: 0 }];
  cursor.ensure(46);
  const headerY = cursor.y;
  doc.rect(LAYOUT.left, headerY, LAYOUT.contentWidth, 24).fill(COLOR.headerBg);
  doc.fillColor(COLOR.ink).font(FONT.bold).fontSize(9.5)
    .text("Description", 56, headerY + 7, { width: 282 })
    .text(info.cycleHeader || "Billing Cycle", 346, headerY + 7, { width: 92 })
    .text("Amount", 438, headerY + 7, { width: 101, align: "right" });
  cursor.advance(30);

  const money = (v) => "BDT " + Number(v || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  for (const item of items) {
    const cells = [
      { text: item.description, x: 56, width: 282, style: { font: FONT.regular, size: 9.5, color: COLOR.ink } },
      { text: item.cycle, x: 346, width: 92, style: { font: FONT.regular, size: 9.5, color: COLOR.ink } },
      { text: money(item.amount), x: 438, width: 101, style: { font: FONT.regular, size: 9.5, color: COLOR.ink, align: "right" } }
    ];
    const boxes = cells.map((cell) => makeBox(doc, cell.text, cell.x, 0, cell.width, cell.style));
    const height = Math.max(0, ...boxes.map((box) => box.height));
    cursor.ensure(height + 12);
    boxes.forEach((box, i) => { box.y = cursor.y; drawBox(doc, box); cells[i].box = box; });
    cursor.advance(height + 10);
    doc.moveTo(LAYOUT.left, cursor.y).lineTo(LAYOUT.right, cursor.y).strokeColor(COLOR.line).lineWidth(0.7).stroke();
    cursor.advance(4);
  }
}

function renderSummary(doc, cursor, info) {
  cursor.advance(10);
  const labelCell = (text, style = {}) => ({ text, x: 330, width: 105, style: { font: FONT.regular, size: 9.5, color: COLOR.muted, ...style } });
  const valueCell = (text, style = {}) => ({ text, x: 438, width: 101, style: { font: FONT.regular, size: 9.5, color: COLOR.body, align: "right", ...style } });
  const money = (v) => "BDT " + Number(v || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  addRow(doc, cursor, [labelCell("Subtotal"), valueCell(money(info.subtotal))], 5);
  const vatPct = Number(info.vatPct || 0);
  if (vatPct > 0) {
    addRow(doc, cursor, [labelCell(`VAT / Tax (${vatPct}%)`), valueCell(money(info.vatAmount))], 5);
  }
  if (Number(info.discountAmount || 0) > 0) {
    addRow(doc, cursor, [labelCell(info.discountLabel || "Credit"), valueCell("-" + money(info.discountAmount))], 5);
  }

  cursor.ensure(34);
  doc.rect(330, cursor.y - 4, 217, 27).fill(COLOR.totalBg);
  addRow(doc, cursor, [
    labelCell(info.totalLabel || "Total", { font: FONT.bold, size: 10.5, color: COLOR.ink }),
    valueCell(money(info.grandTotal), { font: FONT.bold, size: 10.5, color: COLOR.ink })
  ], 8);

  if (info.balanceDue != null) {
    addRow(doc, cursor, [
      labelCell("Balance Due", { font: FONT.bold, color: COLOR.paid }),
      valueCell(money(info.balanceDue), { font: FONT.bold, color: COLOR.paid })
    ], 5);
  }
}

function renderPaymentBlock(doc, cursor, info) {
  cursor.advance(18);
  cursor.ensure(50);
  doc.moveTo(LAYOUT.left, cursor.y).lineTo(LAYOUT.right, cursor.y).strokeColor(COLOR.line).lineWidth(0.8).stroke();
  cursor.advance(14);
  addRow(doc, cursor, [{
    text: info.paymentHeading || "Payment Details", x: LAYOUT.left, width: LAYOUT.contentWidth,
    style: { font: FONT.bold, size: 9.5, color: COLOR.ink }
  }], 8);
  const lines = Array.isArray(info.paymentLines) ? info.paymentLines : String(info.paymentLines || "").split("\n");
  for (const line of lines.filter((v) => String(v || "").trim())) {
    addRow(doc, cursor, [{
      text: line, x: LAYOUT.left, width: LAYOUT.contentWidth,
      style: { font: FONT.regular, size: 9, color: COLOR.muted }
    }], 3);
  }
}

function renderFooter(doc, cursor, brand, info) {
  if (cursor.y > LAYOUT.footerY - 46) {
    doc.addPage();
    cursor.y = LAYOUT.top;
  }
  doc.moveTo(LAYOUT.left, LAYOUT.footerY - 16).lineTo(LAYOUT.right, LAYOUT.footerY - 16)
    .strokeColor(COLOR.line).lineWidth(0.8).stroke();
  doc.fillColor(COLOR.faint).font(FONT.regular).fontSize(8.5)
    .text(`Thank you for choosing ${brand.company_name || ""}.`, LAYOUT.left, LAYOUT.footerY,
      { width: LAYOUT.contentWidth, align: "center" });
  const contact = [];
  if (brand.support_phone) contact.push(`Helpline: ${brand.support_phone}`);
  if (brand.support_email) contact.push(`Email: ${brand.support_email}`);
  const second = [contact.join("   "), `This is a computer-generated ${info.docWord || "document"}.`]
    .filter(Boolean).join("   ·   ");
  if (second) {
    doc.text(second, LAYOUT.left, LAYOUT.footerY + 12, { width: LAYOUT.contentWidth, align: "center" });
  }
}

function drawBadge(doc, badge) {
  if (!badge || !badge.text) return;
  const isPaid = badge.text === "PAID";
  doc.roundedRect(badge.x, badge.y, badge.width, badge.height, 4)
    .fill(isPaid ? COLOR.paidBg : COLOR.unpaidBg);
  doc.fillColor(isPaid ? COLOR.paid : COLOR.unpaid).font(FONT.bold).fontSize(9)
    .text(badge.text, badge.x, badge.y + 6, { width: badge.width, align: "center" });
}

/**
 * Render the complete document into an open PDFDocument instance.
 * Returns the header geometry (useful for layout regression tests).
 */
function renderBrandedDocument(doc, { brand = {}, doc: info = {}, logoBuffer = null } = {}) {
  const logo = openLogo(doc, logoBuffer);
  const header = computeHeaderLayout(doc, { brand, doc: info, logoHeight: logo ? logo.height : 0 });

  if (logo) {
    doc.image(logo.image, LAYOUT.leftColumnX, LAYOUT.top, { width: logo.width, height: logo.height });
  }
  for (const box of header.left) drawBox(doc, box);
  doc.moveTo(LAYOUT.rightColumnX, header.accentY).lineTo(LAYOUT.right, header.accentY)
    .strokeColor(COLOR.blue).lineWidth(2).stroke();
  for (const box of header.right) drawBox(doc, box);
  drawBadge(doc, header.badge);

  doc.moveTo(LAYOUT.left, header.dividerY).lineTo(LAYOUT.right, header.dividerY)
    .strokeColor("#cbd5e1").lineWidth(1).stroke();

  const cursor = makeCursor(doc, header.dividerY + 20);
  renderBillTo(doc, cursor, info.billTo);
  renderItemsTable(doc, cursor, info);
  renderSummary(doc, cursor, info);
  renderPaymentBlock(doc, cursor, info);
  renderFooter(doc, cursor, brand, info);
  return { ...header, endY: cursor.y };
}

module.exports = {
  LAYOUT,
  COLOR,
  FONT,
  makeBox,
  drawBox,
  computeHeaderLayout,
  renderBrandedDocument,
  brandDetailLines
};
