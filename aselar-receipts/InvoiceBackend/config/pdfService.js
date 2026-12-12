// Install: npm install jspdf jsdom uuid
const { bucket } = require('../config/firebase');
const { v4: uuidv4 } = require('uuid');
const { jsPDF } = require('jspdf');

const QRCode = require('qrcode');

// ───────────── helpers ─────────────
const BLUE = [47, 95, 179];
const BORDER = [174, 191, 224];
const SHADE = [238, 242, 250];
const TOTAL_SHADE = [207, 220, 242];

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

const toNum = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  const n = parseFloat(String(v ?? '').replace(/[^0-9.-]+/g, ''));
  return Number.isFinite(n) ? n : 0;
};

const money = (n) =>
  Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const bwp = (n) => `P${money(n)}`;

// Dates are stored as UTC midnight, so format in UTC
const formatDate = (d) => {
  if (!d) return '';
  const dt = new Date(d);
  if (isNaN(dt.getTime())) return '';
  return dt.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
};

const CATEGORY_LABEL = { standard: '14%', zero: '0%', exempt: 'Exempt' };

// ───────────── logo loading ─────────────
const MAX_LOGO_BYTES = 2 * 1024 * 1024;

// Returns { dataUrl, format } or null. Never throws: a missing logo must not break the PDF.
const loadLogo = async (src) => {
  try {
    console.log('🖼️ Logo source received:', typeof src === 'string' ? src.slice(0, 120) : src);
    if (!src || typeof src !== 'string') {
      console.log('🖼️ Logo skipped: nothing was sent');
      return null;
    }

    let buffer;
    if (src.startsWith('data:image/')) {
      const match = /^data:image\/[a-z+.-]+;base64,(.+)$/i.exec(src);
      if (!match) {
        console.log('🖼️ Logo skipped: data URL is not base64');
        return null;
      }
      buffer = Buffer.from(match[1], 'base64');
    } else {
      // relative paths (e.g. /uploads/logo.png) are resolved against LOGO_BASE_URL
      let url = src;
      if (!/^https?:\/\//i.test(src)) {
        const base = process.env.LOGO_BASE_URL;
        if (!base) {
          console.log('🖼️ Logo skipped: relative path and LOGO_BASE_URL is not set');
          return null;
        }
        url = new URL(src, base).toString();
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      try {
        const res = await fetch(url, { signal: controller.signal });
        if (!res.ok) {
          console.log(`🖼️ Logo skipped: ${url} returned ${res.status}`);
          return null;
        }
        buffer = Buffer.from(await res.arrayBuffer());
      } finally {
        clearTimeout(timer);
      }
    }

    if (buffer.length === 0 || buffer.length > MAX_LOGO_BYTES) {
      console.log(`🖼️ Logo skipped: size ${buffer.length} bytes is empty or over the limit`);
      return null;
    }

    // detect the real type from the file header
    let format = null;
    let mime = null;
    if (buffer[0] === 0x89 && buffer[1] === 0x50) { format = 'PNG'; mime = 'png'; }
    else if (buffer[0] === 0xff && buffer[1] === 0xd8) { format = 'JPEG'; mime = 'jpeg'; }
    else if (buffer.slice(0, 4).toString() === 'RIFF' && buffer.slice(8, 12).toString() === 'WEBP') { format = 'WEBP'; mime = 'webp'; }

    if (!format) {
      console.log('🖼️ Logo skipped: not a PNG, JPEG or WebP file');
      return null;
    }

    console.log(`🖼️ Logo loaded: ${format}, ${buffer.length} bytes`);
    return { dataUrl: `data:image/${mime};base64,${buffer.toString('base64')}`, format };
  } catch (error) {
    console.error('🖼️ Logo failed:', error.message, error.cause ? `(${error.cause.code || error.cause.message})` : '');
    return null;
  }
};
class PDFServiceJsPDF {
  async generatePDFFromHTML(htmlContent, invoiceData = {}) {
    try {
      const pdf = new jsPDF('p', 'mm', 'a4');

      const logo = await loadLogo(invoiceData.companyInfo?.logoUrl);

      // Add content to PDF with proper formatting
      this.buildInvoicePDF(pdf, invoiceData, logo);
      
      return Buffer.from(pdf.output('arraybuffer'));
    } catch (error) {
      console.error('Error generating PDF:', error);
      throw new Error(`PDF generation failed: ${error.message}`);
    }
  }

  async generateQRCode(url, options = {}) {
    try {
      const qrOptions = {
        width: 200,
        margin: 2,
        color: {
          dark: '#000000',
          light: '#FFFFFF'
        },
        errorCorrectionLevel: 'M',
        ...options
      };

      // Generate QR code as base64 data URL
      const qrCodeDataURL = await QRCode.toDataURL(url, qrOptions);
      return qrCodeDataURL;
    } catch (error) {
      console.error('Error generating QR code:', error);
      throw new Error(`QR code generation failed: ${error.message}`);
    }
  }

  // Tax invoice laid out like the on-screen template
  buildInvoicePDF(pdf, data, logo = null) {
    const pageW = pdf.internal.pageSize.getWidth();
    const pageH = pdf.internal.pageSize.getHeight();
    const margin = 15;
    const right = pageW - margin;
    const contentW = pageW - margin * 2; // 180mm
    const bottomLimit = pageH - 30; // room for the footer

    const tax = data.taxInfo || {};
    const company = data.companyInfo || {};
    const client = data.clientInfo || {};
    const bank = data.bankingInfo || {};

    const isInput = tax.direction === 'input';
    const currency = String(tax.currency || 'BWP').toUpperCase();
    const foreign = currency !== 'BWP';
    const rate = foreign ? toNum(tax.exchangeRate) || 1 : 1;
    const isReverse = !!tax.reverseCharge;

    let y = 15;

    const setFont = (style = 'normal', size = 9, color = [0, 0, 0]) => {
      pdf.setFont('helvetica', style);
      pdf.setFontSize(size);
      pdf.setTextColor(color[0], color[1], color[2]);
    };

    const newPage = () => {
      pdf.addPage();
      y = 15;
    };

    const ensureSpace = (h) => {
      if (y + h > bottomLimit) newPage();
    };

    // ── Top: details table (left) + logo (right) ──
    const partyName = client.companyName || client.addressedTo || '';
    const contactPerson = client.companyName && client.addressedTo ? client.addressedTo : '';

    const metaRows = (isInput
      ? [
          ['Date', formatDate(tax.invoiceDate)],
          ['Supplier Name', partyName],
          ['Supplier TIN', client.tin],
          ['Supplier Invoice No.', tax.supplierInvoiceNumber],
          ['Reference', data.invoiceNumber],
          ['Purchase Type', tax.purchaseType === 'imported' ? 'Imported' : 'Local'],
        ]
      : [
          ['Date', formatDate(tax.invoiceDate)],
          ['Customer Name', partyName],
          ['Customer Contact Person', contactPerson],
          ['Customer TIN', client.tin],
          ['Invoice Reference', data.invoiceNumber],
          ['Due Date', formatDate(tax.dueDate)],
          ['VAT Number', company.vatNumber],
          ['TIN', company.tin],
        ]
    ).filter(([, value]) => !!value);

    const labelW = 44;
    const valueW = 62;
    let metaY = y;
    pdf.setLineWidth(0.2);
    metaRows.forEach(([label, value]) => {
      setFont('bold', 8.5, [17, 17, 17]);
      const valueLines = pdf.splitTextToSize(String(value), valueW - 4);
      const h = Math.max(6, valueLines.length * 4 + 2);

      pdf.setDrawColor(BORDER[0], BORDER[1], BORDER[2]);
      pdf.setFillColor(SHADE[0], SHADE[1], SHADE[2]);
      pdf.rect(margin, metaY, labelW, h, 'FD');
      pdf.rect(margin + labelW, metaY, valueW, h);

      setFont('bold', 8, [91, 102, 120]);
      pdf.text(label, margin + 2, metaY + 4);
      setFont('bold', 8.5, [17, 17, 17]);
      valueLines.forEach((ln, i) => pdf.text(ln, margin + labelW + 2, metaY + 4 + i * 4));
      metaY += h;
    });

    // Logo top-right (fits inside 50 x 25 mm, keeps its proportions)
    let topEnd = y;
    let drewLogo = false;
    if (logo) {
      try {
        const props = pdf.getImageProperties(logo.dataUrl);
        const scale = Math.min(50 / props.width, 25 / props.height);
        const w = props.width * scale;
        const h = props.height * scale;
        pdf.addImage(logo.dataUrl, logo.format, right - w, y, w, h);
        topEnd = y + h;
        drewLogo = true;
      } catch (error) {
        console.error('Could not draw logo:', error.message);
      }
    }

    // No logo (or it failed): print the business name instead
    if (!drewLogo) {
      setFont('bold', 15, BLUE);
      const nameLines = pdf.splitTextToSize(company.name || '', 60);
      nameLines.forEach((ln, i) => pdf.text(ln, right, y + 6 + i * 6.5, { align: 'right' }));
      topEnd = y + 6 + nameLines.length * 6.5;
    }

    y = Math.max(metaY, topEnd) + 10;

    // ── Title ──
    setFont('bold', 14, [17, 17, 17]);
    pdf.text(isInput ? 'PURCHASE RECORD' : 'TAX INVOICE', pageW / 2, y, { align: 'center' });
    y += 8;

    // ── Items table ──
    const cols = [
      { w: 12 },  // item no
      { w: 70 },  // description
      { w: 28 },  // unit price
      { w: 16 },  // vat
      { w: 14 },  // qty
      { w: 40 },  // total
    ];
    const colX = [];
    cols.reduce((x, c, i) => {
      colX[i] = x;
      return x + c.w;
    }, margin);

    const drawTableHeader = () => {
      pdf.setFillColor(243, 246, 252);
      pdf.setDrawColor(142, 170, 219);
      pdf.setLineWidth(0.25);
      pdf.rect(margin, y, contentW, 8, 'FD');
      pdf.setFont('times', 'italic');
      pdf.setFontSize(9.5);
      pdf.setTextColor(51, 51, 51);
      const heads = [
        'Item',
        'Description',
        foreign ? `Unit (${currency})` : 'Unit Price',
        'VAT',
        'Qty',
        foreign ? 'Total (BWP)' : 'Total Price',
      ];
      heads.forEach((h, i) => pdf.text(h, colX[i] + cols[i].w / 2, y + 5.4, { align: 'center' }));
      y += 8;
    };

    // build line view (older invoices may have no stored line amounts)
    const lines = (Array.isArray(data.fields) ? data.fields : []).map((f, i) => {
      const category = CATEGORY_LABEL[f.taxCategory] ? f.taxCategory : 'standard';
      const qty = toNum(f.field3);
      const unit = toNum(f.field4);
      const net = toNum(f.lineNet) > 0 ? toNum(f.lineNet) : round2(qty * unit * rate);
      return { no: i + 1, name: String(f.field1 || ''), description: String(f.field2 || ''), qty, unit, category, net };
    });

    drawTableHeader();

    if (lines.length === 0) {
      setFont('italic', 9, [153, 153, 153]);
      pdf.text('No products found.', pageW / 2, y + 7, { align: 'center' });
      y += 12;
    }

    lines.forEach((l, idx) => {
      setFont('bold', 8.5);
      const nameLines2 = pdf.splitTextToSize(l.name, cols[1].w - 4);
      setFont('normal', 8);
      const descLines = l.description ? pdf.splitTextToSize(l.description, cols[1].w - 4) : [];
      const h = Math.max(8, nameLines2.length * 4 + descLines.length * 3.6 + 4);

      if (y + h > bottomLimit) {
        newPage();
        drawTableHeader();
      }

      pdf.setDrawColor(183, 199, 230);
      pdf.setLineWidth(0.2);
      pdf.setFillColor(246, 248, 253);
      cols.forEach((c, i) => pdf.rect(colX[i], y, c.w, h, idx % 2 === 1 ? 'FD' : 'S'));

      setFont('normal', 8.5);
      pdf.text(String(l.no), colX[0] + cols[0].w / 2, y + 5, { align: 'center' });

      setFont('bold', 8.5);
      nameLines2.forEach((ln, i) => pdf.text(ln, colX[1] + 2, y + 5 + i * 4));
      setFont('normal', 8, [85, 85, 85]);
      descLines.forEach((ln, i) => pdf.text(ln, colX[1] + 2, y + 5 + nameLines2.length * 4 + i * 3.6));

      setFont('normal', 8.5);
      pdf.text(foreign ? `${currency} ${money(l.unit)}` : bwp(l.unit), colX[2] + cols[2].w - 2, y + 5, { align: 'right' });
      pdf.text(CATEGORY_LABEL[l.category], colX[3] + cols[3].w / 2, y + 5, { align: 'center' });
      pdf.text(String(l.qty), colX[4] + cols[4].w / 2, y + 5, { align: 'center' });
      pdf.text(bwp(l.net), colX[5] + cols[5].w - 2, y + 5, { align: 'right' });

      y += h;
    });

    y += 6;

    // ── Banking box (left) + totals (right) ──
    const subtotal = toNum(data.addition);
    const vat = toNum(data.vat);
    const total = toNum(data.totalSum);
    const standard = toNum(tax.standardRatedAmount);
    const zero = toNum(tax.zeroRatedAmount);
    const exempt = toNum(tax.exemptAmount);

    const totalRows = [];
    if (zero > 0 || exempt > 0) {
      totalRows.push({ label: 'Standard-rated (14%)', value: bwp(standard) });
      totalRows.push({ label: 'Zero-rated (0%)', value: bwp(zero) });
      totalRows.push({ label: 'Exempt', value: bwp(exempt) });
    }
    totalRows.push({ label: 'Sub-Total', value: bwp(subtotal) });
    totalRows.push({ label: 'VAT (14%)', value: bwp(vat) });
    if (isReverse) {
      totalRows.push({ label: 'Reverse-charge VAT', value: bwp(toNum(tax.reverseChargeVat)) });
    }
    totalRows.push({ label: 'Total Price', value: bwp(total), strong: true });

    const rowH = 6.5;
    const totalsH = totalRows.length * rowH;

    const bankLines = [];
    if (!isInput) {
      if (bank.bankName) bankLines.push(['Bank Name: ', bank.bankName]);
      if (bank.accountName) bankLines.push(['Account Name: ', bank.accountName]);
      if (bank.accountNumber) bankLines.push(['Account Number: ', bank.accountNumber]);
      if (bank.branchName) bankLines.push(['Branch: ', bank.branchName]);
      if (bank.swiftCode) bankLines.push(['SWIFT Code: ', bank.swiftCode]);
    }
    const bankW = 88;
    const bankH = bankLines.length ? 10 + bankLines.length * 4.8 : 0;

    ensureSpace(Math.max(totalsH, bankH));

    if (bankLines.length) {
      pdf.setDrawColor(85, 85, 85);
      pdf.setLineWidth(0.3);
      pdf.rect(margin, y, bankW, bankH);
      pdf.setFont('times', 'bold');
      pdf.setFontSize(11);
      pdf.setTextColor(0, 0, 0);
      pdf.text('BANKING DETAILS', margin + 3, y + 6);
      bankLines.forEach(([label, value], i) => {
        const ly = y + 11.5 + i * 4.8;
        setFont('bold', 8.5);
        pdf.text(label, margin + 3, ly);
        const lw = pdf.getTextWidth(label);
        setFont('normal', 8.5);
        pdf.text(String(value), margin + 3 + lw, ly);
      });
    }

    const totalsW = 78;
    const tx = right - totalsW;
    totalRows.forEach((r, i) => {
      const ry = y + i * rowH;
      if (r.strong) {
        pdf.setFillColor(TOTAL_SHADE[0], TOTAL_SHADE[1], TOTAL_SHADE[2]);
        pdf.rect(tx, ry, totalsW, rowH, 'F');
        setFont('bold', 10, [17, 17, 17]);
      } else {
        setFont('italic', 9, [51, 51, 51]);
      }
      pdf.text(r.label, tx + 44, ry + 4.6, { align: 'right' });
      pdf.text(r.value, right - 2, ry + 4.6, { align: 'right' });
    });

    y += Math.max(totalsH, bankH) + 6;

    // ── Notes ──
    const notes = [];
    if (foreign) {
      const foreignTotal = round2(lines.reduce((s, l) => s + l.qty * l.unit, 0));
      notes.push(`Invoice total ${currency} ${money(foreignTotal)} converted at 1 ${currency} = BWP ${rate.toFixed(4)}.`);
    }
    if (isReverse) {
      notes.push('Reverse charge applies: no VAT was charged by the supplier. The VAT shown is self-assessed by the recipient.');
    }
    notes.forEach((n) => {
      setFont('normal', 8, [91, 102, 120]);
      const nl = pdf.splitTextToSize(n, contentW);
      ensureSpace(nl.length * 3.8 + 2);
      nl.forEach((ln, i) => pdf.text(ln, margin, y + i * 3.8));
      y += nl.length * 3.8 + 2;
    });

    // ── Terms ──
    if (!isInput) {
      const terms = [
        'Payment is due within 30 days from the date of invoice.',
        'Late payments may incur interest charges.',
        'Please remit payment to the banking details provided above.',
      ];
      y += 3;
      ensureSpace(terms.length * 3.6 + 6);
      setFont('bolditalic', 7.5, [68, 68, 68]);
      pdf.text('Ts & Cs', margin, y);
      y += 4;
      setFont('italic', 7.5, [68, 68, 68]);
      terms.forEach((t, i) => {
        pdf.text(`${i + 1}. ${t}`, margin + 2, y);
        y += 3.6;
      });
    }

    // ── Footer on every page: business details in blue ──
    const taxLine = [
      company.vatNumber && `VAT Number - ${company.vatNumber}`,
      company.tin && `TIN - ${company.tin}`,
    ].filter(Boolean).join('   |   ');
    const contactLine = [
      company.phone && `Tel: ${company.phone}`,
      company.email && `Email: ${company.email}`,
    ].filter(Boolean).join('   |   ');
    const addressLine = String(company.address || '').replace(/\s*\n\s*/g, ', ').trim();

    const totalPages = pdf.internal.getNumberOfPages();
    for (let p = 1; p <= totalPages; p++) {
      pdf.setPage(p);
      let fy = pageH - 24;
      pdf.setDrawColor(201, 214, 238);
      pdf.setLineWidth(0.3);
      pdf.line(margin, fy - 5, right, fy - 5);

      setFont('bold', 9.5, BLUE);
      pdf.text(company.name || '', pageW / 2, fy, { align: 'center' });
      fy += 4.5;
      setFont('bold', 8.5, BLUE);
      if (taxLine) { pdf.text(taxLine, pageW / 2, fy, { align: 'center' }); fy += 4.2; }
      if (contactLine) { pdf.text(contactLine, pageW / 2, fy, { align: 'center' }); fy += 4.2; }
      if (addressLine) {
        setFont('italic', 8.5, BLUE);
        pdf.text(addressLine, pageW / 2, fy, { align: 'center' });
      }
      if (totalPages > 1) {
        setFont('normal', 7.5, [136, 136, 136]);
        pdf.text(`Page ${p} of ${totalPages}`, right, pageH - 6, { align: 'right' });
      }
    }
  }

  async uploadToFirebase(pdfBuffer, filename, metadata = {}) {
    try {
      const file = bucket.file(`invoices/${filename}`);
      const token = uuidv4();

      await file.save(pdfBuffer, {
        metadata: {
          contentType: 'application/pdf',
          metadata: {
            firebaseStorageDownloadTokens: token,
            createdAt: new Date().toISOString(),
            ...metadata
          }
        },
        resumable: false
      });

      // Make the file publicly accessible
      await file.makePublic();

      // Generate public URL with token
      const publicUrl = `https://storage.googleapis.com/${bucket.name}/invoices/${filename}?token=${token}`;

      return {
        publicUrl,
        filename,
        bucket: bucket.name,
        path: `invoices/${filename}`
      };
    } catch (error) {
      console.error('Error uploading to Firebase:', error);
      throw new Error(`Firebase upload failed: ${error.message}`);
    }
  }

  // NEW METHOD: Generate QR code for existing upload result
  async generateQRForUpload(uploadResult) {
    try {
      const qrCodeBase64 = await this.generateQRCode(uploadResult.publicUrl);
      return {
        ...uploadResult,
        qrCodeBase64
      };
    } catch (error) {
      console.error('Error generating QR for upload:', error);
      // Return original result if QR generation fails
      return uploadResult;
    }
  }

  // Convenience method to generate filename
  generateFilename(invoiceNumber) {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    return `invoice-${invoiceNumber}-${timestamp}.pdf`;
  }
}

module.exports = {PDFServiceJsPDF};