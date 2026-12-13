import React, { useState, useEffect, useRef } from 'react';
import { Send, MessageCircle, QrCode, Printer, FileSpreadsheet } from 'lucide-react';
import Modal from 'react-modal';
import jsQR from 'jsqr'; // For QR code scanning
import { useSearchParams } from 'react-router-dom';
import styles from './InvoiceTemplate.module.css';
import invoiceCss from './InvoiceTemplate.module.css?inline'; // same stylesheet as a string, for the PDF html
import ReactDOMServer from 'react-dom/server';
import InvoiceSMSModal from './InvoiceSMSModal';
import InvoiceWhatsAppModal from './InvoiceWhatsAppModal';
import { toast } from "react-toastify";
import { useSellerContext } from '../Sellers/SellerNameProvider';
import beep from "../assets/beep-329314.mp3"
// Bind modal to app element for accessibility
Modal.setAppElement('#root');

// Plain addresses of the invoice service and the auth service (set VITE_INVOICE_SERVICE_URL and
// VITE_AUTH_SERVICE_URL in production). Trailing slashes are removed here; every request below adds
// "/api/..." itself, so do not put "/api" in the variables.
const INVOICE_URL = String(import.meta.env.VITE_INVOICE_SERVICE_URL || 'http://localhost:5004').replace(/\/+$/, '');
const AUTH_URL = String(import.meta.env.VITE_AUTH_SERVICE_URL || '').replace(/\/+$/, '');

// The login cookie does not travel between different addresses in production, so the saved token is also sent as a header
const authHeaders = (): Record<string, string> => {
  const token = localStorage.getItem('token');
  return token ? { Authorization: `Bearer ${token}` } : {};
};

type TaxCategory = 'standard' | 'zero' | 'exempt';

interface InvoiceItem {
  field1: string;
  field2: string;
  field3: number;
  field4: number;
  taxCategory?: TaxCategory;
  lineNet?: number;
  lineVat?: number;
  _id?: string;
}

interface InvoiceData {
  _id: string;
  vat: string;
  totalSum: string;
  invoiceNumber: string;
  fields: InvoiceItem[];
  addition?: string;
  date?: string;
  dueDate?: string;
  createdAt?: string;
  updatedAt?: string;
  user?: string;
  direction?: 'output' | 'input';
  counterpartyName?: string;
  counterpartyTin?: string;
  supplierInvoiceNumber?: string;
  currency?: string;
  exchangeRate?: number;
  rateSource?: 'none' | 'api' | 'manual';
  foreignSubtotal?: number;
  purchaseType?: 'local' | 'imported';
  reverseCharge?: boolean;
  reverseChargeVat?: number;
  supplierCountry?: string;
  customsVat?: number | null;
  businessName?: string;
  businessTin?: string;
  businessVatNumber?: string;
  __v?: number;
}

interface Banking {
  accountName: string;
  bankName: string;
  accountNumber: string;
  branchName: string;
  swiftCode: string;
  accountType: string;
}

interface BusinessData {
  _id: string;
  businessNature: string;
  place: string;
  businessNumber: string;
  businessDescription: string;
  user: string;
}

interface ProfileData {
  _id: string;
  nameOfBusiness: string;
  emailBusiness: string;
  businessPhone: string;
  profilePicture: string;
  place?: string;
  city?: string;
  businessTin?: string;
  vatRegistrationNumber?: string;
}

interface ReceiversData {
  companyName: string;
  addressedTo: string;
  phone: string;
  email: string;
  preparedBy: string;
}

// ───────────── helpers ─────────────
const VAT_RATE = 0.14;

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

const toNum = (v: unknown): number => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  const n = parseFloat(String(v ?? '').replace(/[^0-9.-]+/g, ''));
  return Number.isFinite(n) ? n : 0;
};

const money = (n: number) =>
  n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const bwp = (n: number) => `P${money(n)}`;

// Dates are stored as UTC midnight (from the date picker), so format in UTC
const formatDate = (d?: string) => {
  if (!d) return '';
  const dt = new Date(d);
  if (isNaN(dt.getTime())) return '';
  return dt.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
};

const isoDate = (d?: string) => {
  if (!d) return '';
  const dt = new Date(d);
  return isNaN(dt.getTime()) ? '' : dt.toISOString().slice(0, 10);
};

const CATEGORY_LABEL: Record<TaxCategory, string> = { standard: '14%', zero: '0%', exempt: 'Exempt' };
const CATEGORY_NAME: Record<TaxCategory, string> = { standard: 'Standard', zero: 'Zero-rated', exempt: 'Exempt' };

const optionalJson = async (request: Promise<Response>) => {
  try {
    const res = await request;
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
};

// ───────────── view model (single source for screen, PDF and Excel) ─────────────
interface LineView {
  no: number;
  name: string;
  description: string;
  qty: number;
  unit: number; // in invoice currency
  category: TaxCategory;
  net: number;  // BWP
  vat: number;  // BWP
}

interface InvoiceView {
  isInput: boolean;
  number: string;
  date: string;
  dueDate: string;
  partyName: string;
  partyTin: string;
  contactName: string;
  contactPhone: string;
  contactEmail: string;
  supplierInvoiceNumber: string;
  purchaseType: 'local' | 'imported';
  isReverse: boolean;
  currency: string;
  rate: number;
  rateSource: string;
  foreignSubtotal: number;
  lines: LineView[];
  standard: number;
  zero: number;
  exempt: number;
  subtotal: number;
  vat: number;
  reverseVat: number;
  supplierCountry: string;
  customsVat: number | null; // VAT paid at customs (imported goods); null = not entered, so VAT is the 14% estimate
  total: number;
  issuer: {
    name: string;
    tin: string;
    vat: string;
    phone: string;
    email: string;
    address: string;
    logo: string;
  };
}

const buildView = (
  inv: InvoiceData,
  profile: ProfileData | null,
  business: BusinessData | null,
  receiver: ReceiversData | null
): InvoiceView => {
  const isInput = inv.direction === 'input';
  const currency = (inv.currency || 'BWP').toUpperCase();
  const rate = currency === 'BWP' ? 1 : inv.exchangeRate || 1;

  const lines: LineView[] = (inv.fields || []).map((f, i) => {
    const category: TaxCategory = f.taxCategory || 'standard';
    const qty = toNum(f.field3);
    const unit = toNum(f.field4);
    // Older invoices have no stored line amounts, so fall back to calculating them
    const net = f.lineNet && f.lineNet > 0 ? f.lineNet : round2(qty * unit * rate);
    const vat = category === 'standard' ? (f.lineVat && f.lineVat > 0 ? f.lineVat : round2(net * VAT_RATE)) : 0;
    return { no: i + 1, name: f.field1, description: f.field2, qty, unit, category, net, vat };
  });

  const sumBy = (c: TaxCategory) => round2(lines.filter((l) => l.category === c).reduce((s, l) => s + l.net, 0));
  const standard = sumBy('standard');
  const zero = sumBy('zero');
  const exempt = sumBy('exempt');

  const subtotal = toNum(inv.addition) || round2(standard + zero + exempt);
  const vat = toNum(inv.vat);
  const total = toNum(inv.totalSum) || round2(subtotal + vat);

  const savedName = (inv.counterpartyName || '').trim();
  const receiverMatches =
    !isInput &&
    !!receiver &&
    (!savedName || savedName.toLowerCase() === (receiver.companyName || '').trim().toLowerCase());
  const contact = receiverMatches ? receiver : null;

  const dueDate =
    inv.dueDate ||
    (inv.date ? new Date(new Date(inv.date).getTime() + 30 * 24 * 60 * 60 * 1000).toISOString() : '');

  return {
    isInput,
    number: inv.invoiceNumber,
    date: inv.date || inv.createdAt || '',
    dueDate,
    partyName: savedName || (!isInput ? receiver?.companyName || receiver?.addressedTo || '' : ''),
    partyTin: (inv.counterpartyTin || '').trim(),
    contactName: contact?.addressedTo || '',
    contactPhone: contact?.phone || '',
    contactEmail: contact?.email || '',
    supplierInvoiceNumber: inv.supplierInvoiceNumber || '',
    purchaseType: inv.purchaseType === 'imported' ? 'imported' : 'local',
    isReverse: !!inv.reverseCharge,
    currency,
    rate,
    rateSource: inv.rateSource || 'none',
    foreignSubtotal: inv.foreignSubtotal || 0,
    lines,
    standard,
    zero,
    exempt,
    subtotal,
    vat,
    reverseVat: inv.reverseChargeVat || 0,
    supplierCountry: inv.supplierCountry || '',
    customsVat: typeof inv.customsVat === 'number' ? inv.customsVat : null,
    total,
    issuer: {
      name: inv.businessName || profile?.nameOfBusiness || '',
      tin: inv.businessTin || profile?.businessTin || '',
      vat: inv.businessVatNumber || profile?.vatRegistrationNumber || '',
      phone: profile?.businessPhone || '',
      email: profile?.emailBusiness || '',
      address: [business?.place ?? profile?.place, profile?.city].filter(Boolean).join(', '),
      logo: profile?.profilePicture || '',
    },
  };
};

// ───────────── Excel (CSV) export ─────────────
const csvCell = (v: string | number): string => {
  let s = String(v ?? '');
  // stop typed text being run as a formula in Excel
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

// all-digit TINs would lose leading zeros in Excel, so force them to text
const tinCell = (tin: string): string => (/^\d+$/.test(tin) ? `"=""${tin}"""` : csvCell(tin));

const CSV_HEADERS = [
  'Direction', 'Invoice No', 'Supplier Invoice No', 'Invoice Date', 'Counterparty TIN', 'Counterparty Name',
  'Line', 'Item', 'Description', 'Tax Category', 'Qty', 'Unit Price', 'Currency', 'Exchange Rate',
  'Line Net (BWP)', 'Line VAT (BWP)', 'Reverse Charge', 'Purchase Type',
];

const buildCsv = (view: InvoiceView): string => {
  const rows = view.lines.map((l) =>
    [
      csvCell(view.isInput ? 'Input' : 'Output'),
      csvCell(view.number),
      csvCell(view.supplierInvoiceNumber),
      csvCell(isoDate(view.date)),
      tinCell(view.partyTin),
      csvCell(view.partyName),
      csvCell(l.no),
      csvCell(l.name),
      csvCell(l.description),
      csvCell(CATEGORY_NAME[l.category]),
      csvCell(l.qty),
      csvCell(l.unit.toFixed(2)),
      csvCell(view.currency),
      csvCell(view.rate),
      csvCell(l.net.toFixed(2)),
      csvCell(l.vat.toFixed(2)),
      csvCell(view.isReverse ? 'Yes' : 'No'),
      csvCell(view.isInput ? view.purchaseType : ''),
    ].join(',')
  );
  return [CSV_HEADERS.join(','), ...rows].join('\r\n');
};

// ───────────── the document (pure – also rendered to a string for PDF/print) ─────────────
interface DocProps {
  view: InvoiceView;
  bank: Banking | null;
  sellerName?: string;
}

const InvoiceDocument: React.FC<DocProps> = ({ view, bank, sellerName }) => {
  const { issuer } = view;
  const foreign = view.currency !== 'BWP';
  const title = view.isInput ? 'PURCHASE RECORD' : 'TAX INVOICE';
  const hasBank = !view.isInput && !!bank && !!(bank.bankName || bank.accountNumber);
  const showBreakdown = view.zero > 0 || view.exempt > 0;

  const metaRows: [string, string][] = (view.isInput
    ? [
        ['Date', formatDate(view.date)],
        ['Supplier Name', view.partyName],
        ['Supplier TIN', view.partyTin],
        ['Supplier Invoice No.', view.supplierInvoiceNumber],
        ['Reference', view.number],
        ['Purchase Type', view.purchaseType === 'imported' ? 'Imported' : 'Local'],
        ['Supplier Country', view.supplierCountry],
      ]
    : [
        ['Date', formatDate(view.date)],
        ['Customer Name', view.partyName],
        ['Customer Contact Person', view.contactName],
        ['Customer TIN', view.partyTin],
        ['Invoice Reference', view.number],
        ['Due Date', formatDate(view.dueDate)],
        ['VAT Number', issuer.vat],
        ['TIN', issuer.tin],
      ]
  ).filter(([, value]) => !!value) as [string, string][];

  const taxLine = [
    issuer.vat && `VAT Number – ${issuer.vat}`,
    issuer.tin && `TIN – ${issuer.tin}`,
  ].filter(Boolean).join('  |  ');

  const contactLine = [
    issuer.phone && `Tel: ${issuer.phone}`,
    issuer.email && `Email: ${issuer.email}`,
  ].filter(Boolean).join('  |  ');

  return (
    <div className={styles.sheet}>
      <div className={styles.topRow}>
        <table className={styles.metaTable}>
          <tbody>
            {metaRows.map(([label, value]) => (
              <tr key={label}>
                <th>{label}</th>
                <td>{value}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className={styles.logoBox}>
          {issuer.logo ? (
            <img src={issuer.logo} alt="Company Logo" className={styles.logo} />
          ) : (
            <div className={styles.logoText}>{issuer.name}</div>
          )}
        </div>
      </div>

      <h2 className={styles.docTitle}>{title}</h2>

      <div className={styles.tableWrap}>
        <table className={styles.itemsTable}>
          <thead>
            <tr>
              <th className={styles.colNo}>Item</th>
              <th>Description</th>
              <th className={styles.colNum}>Unit Price{foreign ? ` (${view.currency})` : ''}</th>
              <th className={styles.colSmall}>VAT</th>
              <th className={styles.colSmall}>Qty</th>
              <th className={styles.colNum}>Total Price{foreign ? ' (BWP)' : ''}</th>
            </tr>
          </thead>
          <tbody>
            {view.lines.length > 0 ? (
              view.lines.map((l) => (
                <tr key={l.no}>
                  <td className={styles.cellCenter}>{l.no}</td>
                  <td className={styles.cellDesc}>
                    <div className={styles.itemName}>{l.name}</div>
                    {l.description && <div className={styles.itemDesc}>{l.description}</div>}
                  </td>
                  <td className={styles.cellRight}>{foreign ? `${view.currency} ${money(l.unit)}` : bwp(l.unit)}</td>
                  <td className={styles.cellCenter}>{CATEGORY_LABEL[l.category]}</td>
                  <td className={styles.cellCenter}>{l.qty}</td>
                  <td className={styles.cellRight}>{bwp(l.net)}</td>
                </tr>
              ))
            ) : (
              <tr>
                <td colSpan={6} className={styles.noProducts}>No products found.</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div className={styles.bottomRow}>
        <div className={styles.bankCol}>
          {hasBank && bank && (
            <div className={styles.bankBox}>
              <div className={styles.bankTitle}>BANKING DETAILS</div>
              {bank.bankName && <div><strong>Bank Name:</strong> {bank.bankName}</div>}
              {bank.accountName && <div><strong>Account Name:</strong> {bank.accountName}</div>}
              {bank.accountNumber && <div><strong>Account Number:</strong> {bank.accountNumber}</div>}
              {bank.branchName && <div><strong>Branch:</strong> {bank.branchName}</div>}
              {bank.swiftCode && <div><strong>SWIFT Code:</strong> {bank.swiftCode}</div>}
            </div>
          )}
        </div>
        <table className={styles.totalsTable}>
          <tbody>
            {showBreakdown && (
              <tr><th>Standard-rated (14%)</th><td>{bwp(view.standard)}</td></tr>
            )}
            {showBreakdown && (
              <tr><th>Zero-rated (0%)</th><td>{bwp(view.zero)}</td></tr>
            )}
            {showBreakdown && (
              <tr><th>Exempt</th><td>{bwp(view.exempt)}</td></tr>
            )}
            <tr><th>Sub-Total</th><td>{bwp(view.subtotal)}</td></tr>
            <tr><th>{view.customsVat !== null ? 'VAT paid at customs' : 'VAT (14%)'}</th><td>{bwp(view.vat)}</td></tr>
            {view.isReverse && (
              <tr><th>Reverse-charge VAT</th><td>{bwp(view.reverseVat)}</td></tr>
            )}
            <tr className={styles.grandTotal}><th>Total Price</th><td>{bwp(view.total)}</td></tr>
          </tbody>
        </table>
      </div>

      {foreign && (
        <div className={styles.note}>
          Invoice total {view.currency} {money(view.foreignSubtotal)} converted at 1 {view.currency} = BWP{' '}
          {view.rate.toFixed(4)} ({view.rateSource === 'manual' ? 'manual rate' : 'market rate'}).
        </div>
      )}
      {view.isReverse && (
        <div className={styles.note}>
          Reverse charge applies: no VAT was charged by the supplier. The VAT shown is self-assessed by the recipient.
        </div>
      )}

      {!view.isInput && (
        <div className={styles.terms}>
          <div className={styles.termsTitle}>Ts &amp; Cs</div>
          <ol>
            <li>Payment is due within 30 days from the date of invoice.</li>
            <li>Late payments may incur interest charges.</li>
            <li>Please remit payment to the banking details provided above.</li>
          </ol>
        </div>
      )}

      {sellerName && <div className={styles.preparedBy}>Prepared by: {sellerName}</div>}

      <div className={styles.docFooter}>
        <div className={styles.docFooterName}>{issuer.name}</div>
        {taxLine && <div>{taxLine}</div>}
        {contactLine && <div>{contactLine}</div>}
        {issuer.address && <div className={styles.docFooterAddress}>{issuer.address}</div>}
      </div>
    </div>
  );
};

// ───────────── page ─────────────
const InvoiceTemplate: React.FC = () => {
  const [searchParams] = useSearchParams();
  const invoiceId = searchParams.get('id');

  const [invoice, setInvoice] = useState<InvoiceData | null>(null);
  const [businessData, setBusinessData] = useState<BusinessData | null>(null);
  const [profileData, setProfileData] = useState<ProfileData | null>(null);
  const [receiver, setReceiver] = useState<ReceiversData | null>(null);
  const [bank, setBank] = useState<Banking | null>(null);
  const [isSMSModalOpen, setIsSMSModalOpen] = useState<boolean>(false);
  const [isWhatsAppModalOpen, setIsWhatsAppModalOpen] = useState<boolean>(false);
  const [isQRModalOpen, setIsQRModalOpen] = useState<boolean>(false);
  const [qrCodeData, setQRCodeData] = useState<{ qrCodeBase64: string; downloadUrl: string } | null>(null);
  const [scannedUrl, setScannedUrl] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  let animationFrameId: number;
  const {sellerName}= useSellerContext();

    useEffect(() => {
    async function fetchInvoice() {
      try {
        setLoading(true);
        setError("");

        const invoiceUrl = `${INVOICE_URL}/api/recent-invoice${invoiceId ? `?id=${encodeURIComponent(invoiceId)}` : ''}`;
        const profileUrl = `${AUTH_URL}/api/profile`;
        const jsonHeaders = { 'Content-Type': 'application/json', ...authHeaders() };

        // invoice + profile are required; business, receiver and banking are optional
        const [invoiceResponse, profileResponse, businessJson, receiverJson, bankingJson] = await Promise.all([
          fetch(invoiceUrl, { credentials: "include", headers: authHeaders() }),
          fetch(profileUrl, { headers: jsonHeaders, credentials: "include" }),
          optionalJson(fetch(`${AUTH_URL}/api/get-business`, { headers: jsonHeaders, credentials: "include" })),
          optionalJson(fetch(`${INVOICE_URL}/api/get-receiver`, { headers: jsonHeaders, credentials: "include" })),
          optionalJson(fetch(`${AUTH_URL}/api/user-banking`, { headers: jsonHeaders, credentials: "include" })),
        ]);

        if (!invoiceResponse.ok) {
          const body = await invoiceResponse.json().catch(() => null);
          throw new Error(body?.message || `Failed to fetch invoice (${invoiceResponse.status}) ${invoiceUrl}`);
        }
        if (!profileResponse.ok) {
          throw new Error(`Failed to fetch profile data (${profileResponse.status}) ${profileUrl}`);
        }

        const [invoiceData, profileJson] = await Promise.all([invoiceResponse.json(), profileResponse.json()]);

        setInvoice(invoiceData);
        setProfileData(profileJson);
        setBusinessData(businessJson);
        setReceiver(receiverJson);
        setBank(bankingJson && bankingJson.success ? bankingJson.data : null);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'An error occurred');
        console.error('Error fetching data:', err);
      } finally {
        setLoading(false);
      }
    }

    fetchInvoice();
  }, [invoiceId]);

  const view = invoice ? buildView(invoice, profileData, businessData, receiver) : null;

  // Start QR code scanner
  const startQRScanner = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        videoRef.current.play();
        scanQRCode();
      }
    } catch (err) {
      console.error('Error accessing camera:', err);
      toast.error('Failed to access camera for QR scanning');
    }
  };

  // Stop QR code scanner
  const stopQRScanner = () => {
    if (videoRef.current && videoRef.current.srcObject) {
      const stream = videoRef.current.srcObject as MediaStream;
      stream.getTracks().forEach(track => track.stop());
      videoRef.current.srcObject = null;
    }
    if (animationFrameId) {
      cancelAnimationFrame(animationFrameId);
    }
  };

  // Scan QR code from video feed
  const scanQRCode = () => {
    if (videoRef.current && canvasRef.current) {
      const canvas = canvasRef.current;
      const context = canvas.getContext('2d');
      if (context && videoRef.current.readyState === videoRef.current.HAVE_ENOUGH_DATA) {
        canvas.width = videoRef.current.videoWidth;
        canvas.height = videoRef.current.videoHeight;
        context.drawImage(videoRef.current, 0, 0, canvas.width, canvas.height);
        const imageData = context.getImageData(0, 0, canvas.width, canvas.height);
        const code = jsQR(imageData.data, imageData.width, imageData.height, {
          inversionAttempts: 'dontInvert',
        });

        if (code) {
          setScannedUrl(code.data);
          stopQRScanner();
          const beepSound = new Audio(beep);
          beepSound.play().catch(error => console.error('Error playing beep sound:', error));
          toast.success('QR code scanned successfully!');
        } else {
          animationFrameId = requestAnimationFrame(scanQRCode);
        }
      } else {
        animationFrameId = requestAnimationFrame(scanQRCode);
      }
    }
  };

  // The document as self-contained html (stylesheet included) – used for PDF, send and print
  const generateHTMLContent = () => {
    if (!view) return '<p>No invoice data available.</p>';
    const body = ReactDOMServer.renderToString(
      <InvoiceDocument view={view} bank={bank} sellerName={sellerName} />
    );
    return `<style>${invoiceCss}</style>${body}`;
  };

  // Same payload for SMS, WhatsApp and QR
  const buildRequestData = (extra: Record<string, unknown> = {}) => {
    const htmlContent = generateHTMLContent();
    if (!htmlContent) {
      throw new Error('No invoice content to send');
    }
    return {
      ...extra,
      fields: invoice?.fields,
      vat: invoice?.vat,
      invoiceNumber: invoice?.invoiceNumber,
      totalSum: invoice?.totalSum,
      addition: invoice?.addition,
      htmlContent,
      companyInfo: {
        nameOfBusiness: view?.issuer.name || profileData?.nameOfBusiness,
        place: businessData?.place,
        businessNature: businessData?.businessNature,
        businessPhone: profileData?.businessPhone,
        emailBusiness: profileData?.emailBusiness,
        tin: view?.issuer.tin,
        vatNumber: view?.issuer.vat,
        logo: profileData?.profilePicture
      },
      clientInfo: {
        companyName: view?.partyName || receiver?.companyName,
        addressedTo: receiver?.addressedTo,
        phone: receiver?.phone,
        email: receiver?.email,
        tin: view?.partyTin
      },
      bankingInfo: {
        accountName: bank?.accountName,
        bankName: bank?.bankName,
        accountNumber: bank?.accountNumber,
        branchName: bank?.branchName,
        swiftCode: bank?.swiftCode
      },
      taxInfo: {
        direction: view?.isInput ? 'input' : 'output',
        invoiceDate: view?.date,
        dueDate: view?.dueDate,
        currency: view?.currency,
        exchangeRate: view?.rate,
        standardRatedAmount: view?.standard,
        zeroRatedAmount: view?.zero,
        exemptAmount: view?.exempt,
        reverseCharge: view?.isReverse,
        reverseChargeVat: view?.reverseVat
      }
    };
  };

  const handleQRCode = async () => {
    try {
      const requestData = buildRequestData();

      const response = await fetch(`${INVOICE_URL}/api/generate-invoice-qr`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify(requestData)
      });

      const res = await response.json();
      if (res.success) {
        setQRCodeData({
          qrCodeBase64: res.data.qrCodeBase64,
          downloadUrl: res.data.downloadUrl
        });
        setIsQRModalOpen(true);
        startQRScanner();
        toast.success('QR code generated successfully!');
      } else {
        throw new Error(res.error || 'Failed to generate QR code');
      }
    } catch (error) {
      console.error('Error generating QR code:', error);
      toast.error('Failed to generate QR code: ' + (error instanceof Error ? error.message : 'Unknown error'));
    }
  };

  const closeQRModal = () => {
    setIsQRModalOpen(false);
    setScannedUrl(null);
    setQRCodeData(null);
    stopQRScanner();
  };

  // Print / Save as PDF: prints only the invoice, in a hidden frame
  const handlePrint = () => {
    if (!view) return;
    const html = generateHTMLContent();
    const iframe = document.createElement('iframe');
    iframe.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;';
    document.body.appendChild(iframe);

    const win = iframe.contentWindow;
    if (!win) {
      iframe.remove();
      return;
    }
    const doc = win.document;
    doc.open();
    doc.write(
      `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${view.number}</title></head><body style="margin:0">${html}</body></html>`
    );
    doc.close();

    win.onafterprint = () => iframe.remove();
    // give the logo a moment to load
    setTimeout(() => {
      win.focus();
      win.print();
    }, 400);
  };

  // Excel: one row per line item (opens directly in Excel)
  const handleExportExcel = () => {
    if (!view) return;
    const csv = buildCsv(view);
    const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${view.number}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const handleSMSModalOpen = () => {
    setIsSMSModalOpen(true);
  };

  const handleWhatsAppModalOpen = () => {
    setIsWhatsAppModalOpen(true);
  };

  const SMSModalclose = () => {
    setIsSMSModalOpen(false);
  };

  const WhatsAppModalclose = () => {
    setIsWhatsAppModalOpen(false);
  };

  const handleSubmitSMSModal = async (phoneNumber: string) => {
    try {
      const requestData = buildRequestData({ phoneNumber });

      console.log('Sending SMS with PDF generation...');

      const response = await fetch(`${INVOICE_URL}/api/sms-invoice`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders()
        },
        body: JSON.stringify(requestData)
      });

      const res = await response.json();
      
      if (res.success) {
        toast.success(`SMS sent successfully! PDF available at: ${res.data.downloadUrl}`);
        console.log('PDF Download URL:', res.data.downloadUrl);
      } else {
        toast.error(`Failed to send SMS: ${res.error}`);
      }
    } catch (error) {
      console.error('Error:', error);
      toast.error('An error occurred while sending the SMS.');
    } finally {
      setIsSMSModalOpen(false);
    }
  };

  const handleSubmitWhatsAppModal = async (phoneNumber: string) => {
    try {
      const requestData = buildRequestData({ phoneNumber });

      const response = await fetch(`${INVOICE_URL}/api/whatsapp-invoice`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders()
        },
        body: JSON.stringify(requestData)
      });

      const res = await response.json();
      
      if (res.success) {
        toast.success(`WhatsApp message sent successfully!`);
      } else {
        toast.error(`Failed to send WhatsApp message: ${res.error}`);
      }
    } catch (error) {
      console.error('Error:', error);
      toast.error('An error occurred while sending the WhatsApp message.');
    } finally {
      setIsWhatsAppModalOpen(false);
    }
  };

  if (loading) {
    return <div className={styles.loading}>Loading invoice data...</div>;
  }

  if (error || !view) {
    return <div className={styles.error}>Error: {error || 'No invoice found'}</div>;
  }

  const missingTaxDetails = !view.isInput && (!view.issuer.tin || !view.issuer.vat);

  return (
    <div className={styles.container}>
      {missingTaxDetails && (
        <div className={styles.warning}>
          Your business TIN and/or VAT number is missing, so this is not yet a valid tax invoice. Add them to your
          business profile before sending it.
        </div>
      )}

      <InvoiceDocument view={view} bank={bank} sellerName={sellerName} />

      <div className={styles.actionButtons}>
        {!view.isInput && (
          <>
            <button className={styles.actionButton} onClick={handleSMSModalOpen}>
              <Send size={16} className={styles.buttonIcon} />
              Send SMS
            </button>
            <button className={styles.actionButton} onClick={handleWhatsAppModalOpen}>
              <MessageCircle size={16} className={styles.buttonIcon} />
              WhatsApp
            </button>
            <button className={styles.actionButton} onClick={handleQRCode}>
              <QrCode size={16} className={styles.buttonIcon} />
              QR Code
            </button>
          </>
        )}
        <button className={styles.actionButton} onClick={handlePrint}>
          <Printer size={16} className={styles.buttonIcon} />
          Print / Save PDF
        </button>
        <button className={styles.actionButton} onClick={handleExportExcel}>
          <FileSpreadsheet size={16} className={styles.buttonIcon} />
          Excel
        </button>
      </div>

      <InvoiceSMSModal isOpen={isSMSModalOpen} onClose={SMSModalclose} onSubmit={handleSubmitSMSModal} />
      <InvoiceWhatsAppModal isOpen={isWhatsAppModalOpen} onClose={WhatsAppModalclose} onSubmit={handleSubmitWhatsAppModal} />
      {/* QR Code Modal */}
      <Modal
        isOpen={isQRModalOpen}
        onRequestClose={closeQRModal}
        style={{
          content: {
            top: '50%',
            left: '50%',
            right: 'auto',
            bottom: 'auto',
            marginRight: '-50%',
            transform: 'translate(-50%, -50%)',
            width: '80%',
            maxWidth: '800px',
            padding: '20px',
            borderRadius: '8px',
          },
        }}
      >
        <h2>QR Code Scanner & Viewer</h2>
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '20px' }}>
          {/* QR Code Display */}
          {qrCodeData && (
            <div style={{ textAlign: 'center' }}>
              <h3>Scan this QR code with your mobile device</h3>
              <img
                src={qrCodeData.qrCodeBase64}
                alt="QR Code for PDF"
                style={{ width: '200px', height: '200px', margin: '10px 0' }}
              />
              <a
                href={qrCodeData.downloadUrl}
                download="invoice.pdf"
                style={{ display: 'block', marginTop: '10px', color: '#007bff' }}
              >
                Direct Download PDF
              </a>
            </div>
          )}
          {/* QR Scanner */}
          <div style={{ textAlign: 'center' }}>
            <h3>Scan a QR code with your camera</h3>
            <video ref={videoRef} style={{ width: '100%', maxWidth: '400px', border: '1px solid #ccc' }} />
            <canvas ref={canvasRef} style={{ display: 'none' }} />
          </div>
          {/* Scanned PDF Preview */}
          {scannedUrl && (
            <div style={{ textAlign: 'center' }}>
              <h3>PDF Preview</h3>
              <embed
                src={scannedUrl}
                type="application/pdf"
                width="100%"
                height="400px"
                style={{ border: '1px solid #ccc', marginTop: '10px' }}
              />
              <a
                href={scannedUrl}
                download="invoice.pdf"
                style={{ display: 'block', marginTop: '10px', color: '#007bff' }}
              >
                Download Scanned PDF
              </a>
            </div>
          )}
          <button
            onClick={closeQRModal}
            style={{
              marginTop: '20px',
              padding: '10px 20px',
              background: '#dc3545',
              color: '#fff',
              border: 'none',
              borderRadius: '4px',
              cursor: 'pointer',
            }}
          >
            Close
          </button>
        </div>
      </Modal>
    </div>
  );
};

export default InvoiceTemplate;

