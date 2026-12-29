import React, { useState, useEffect, useRef } from 'react';
import ReactDOMServer from 'react-dom/server';
import styles from "./DetailedReceipt.module.css";
import ReceiverModal from './ReceiverModal';
import { toast } from "react-toastify";
import Modal from 'react-modal';
import jsQR from 'jsqr';
import beep from "../assets/beep-329314.mp3"
import SMSModal from './SMSModal';
import QuoteWhatsAppModal from '../Quotation/QuoteWhatsAppModal';
import EmailModal from './EmailModal';
import useSMSLimit from '../Hooks/useSMSLimit'; 
import { CountryCode } from '../utility/phoneFormat';
import { useCurrency } from '../context/CurrencyContext'
import { formatDecimalCurrency } from '../utility/formatCurrency'
import { fetchReceiptPolicy } from '../Policy/ReceiptPolicyStep'; // NEW (policy) — adjust path if needed
interface ReceiptItem {
  name: string;
  quantity: number;
  price: number;
  discount: number;
  totalPrice: number;
  _id: string;
}

// NEW: ways a lay-buy installment can be paid (same list as the POS payment modal, minus Lay-buy)
const PAYMENT_METHODS = ['Cash', 'Swiped', 'Orange Money', 'MyZaka', 'Pay2Cell', 'Ewallet', 'Other'];

// NEW: one payment applied to a normal sale. A split sale has several, and their amounts
// add up to the receipt total. Missing on receipts made before split payments existed.
interface SalePayment {
  method: string;
  amount: number;
}

// mirrors the laybuy subdocument on the backend
interface LaybuyDetails {
  dueDate: string;
  balanceRemaining: number;
customer?: { name?: string; idNumber?: string; phone?: string };
status: 'active' | 'completed' | 'overdue' | 'cancelled' | 'forfeited';
  reminderSentAt?: string | null;
  overdueNoticeSentAt?: string | null;
}

interface ReceiptData {
  _id: string;
  items: ReceiptItem[];
  receiptsNumber: string;
  subtotal: number;
  discount: number;
  vat: number;
  vatEnabled?: boolean; // NEW: false when the client is not VAT-registered
  total: number;
  cashPaid: number;
  change: number;
  user: string;
  createdBy: string;
  status: string;
  createdAt: string;
  __v: number;
  // NEW
  saleType?: 'full' | 'laybuy';
  laybuy?: LaybuyDetails;
  // NEW (seller): name stamped on the receipt at the moment of sale — this is the source of truth
  seller?: string;
  // NEW: how the sale was paid
  paymentMethod?: string;
  payments?: SalePayment[];
}

interface ApiResponse {
  success: boolean;
  data: ReceiptData;
}

interface ProfileData {
  _id: string;
  nameOfBusiness: string;
  emailBusiness: string;
  businessPhone: string;
  profilePicture: string;
}

interface SellerData {
  name: string;
}

const DetailedReceipt: React.FC = () => {
  const [receipt, setReceipt] = useState<ReceiptData | null>(null);
  const [businessProfile, setBusinessProfile] = useState<ProfileData | null>(null);
  const [seller, setSeller] = useState<SellerData | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [isReceiverModalOpen, setIsReceiverModalOpen] = useState<boolean>(false);
  const [isSMSModalOpen, setIsSMSModalOpen] = useState<boolean>(false);
  const [isWhatsAppModalOpen, setIsWhatsAppModalOpen] = useState<boolean>(false);
  const [isEmailModalOpen, setIsEmailModalOpen] = useState<boolean>(false);
  const [receiverName, setReceiverName] = useState<string>('');
  const [shouldPrint, setShouldPrint] = useState<boolean>(false);
  const [isQRModalOpen, setIsQRModalOpen] = useState<boolean>(false);
  const [qrCodeData, setQRCodeData] = useState<{ qrCodeBase64: string; downloadUrl: string } | null>(null);
  const [scannedUrl, setScannedUrl] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const beepRef = useRef<HTMLAudioElement | null>(null);
  const { currency } = useCurrency();

  // NEW (policy): refund / liability clause set by the business during onboarding
  const [policyClause, setPolicyClause] = useState<string>('');

  // NEW: lay-buy installment payment state
  const [paymentAmount, setPaymentAmount] = useState<string>('');
  // NEW: how this installment was paid (the server requires a method)
  const [paymentMethodChoice, setPaymentMethodChoice] = useState<string>('Cash');
  const [submittingPayment, setSubmittingPayment] = useState<boolean>(false);

useEffect(() => {
  beepRef.current = new Audio(beep);
  beepRef.current.preload = 'auto';
  beepRef.current.load();

  return () => {
    if (beepRef.current) {
      beepRef.current.pause();
      beepRef.current = null;
    }
  };
}, []);

// Reusable success sound for receipt actions.
// Call this only after the relevant operation has succeeded.
const playBeep = () => {
  const audio = beepRef.current;
  if (!audio) return;

  audio.currentTime = 0;
  audio.play().catch((err) => {
    // Browsers may block audio until the user has interacted with the page.
    console.warn('Beep playback was blocked:', err);
  });
};

  let animationFrameId: number;

  // CHANGE 2: initialise the hook
  const {
    isLimitReached,
    remainingSMS,
    timeUntilReset,
    recordSMS,
  } = useSMSLimit();

  // NEW (policy): load the clause once (empty string if the business hasn't set one)
  useEffect(() => {
    let active = true;
    fetchReceiptPolicy().then((clause) => {
      if (active) setPolicyClause(clause);
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const fetchReceipt = async () => {
      try {
        setLoading(true);
        const token=localStorage.getItem('token')
        const [recentReceipt, userProfile] = await Promise.all([
          fetch(`${import.meta.env.VITE_AUTH_SERVICE_URL}api/recent-receipt`, { credentials: "include",
             headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${token}`
        },
           }),
          fetch(`${import.meta.env.VITE_AUTH_SERVICE_URL}api/profile`, { credentials: "include",
             headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${token}`
        },
           })
        ]);

        if (!recentReceipt.ok) throw new Error('Failed to fetch receipt data');
        if (!userProfile.ok) throw new Error('Failed to fetch profile data');

        const [ReceiptData, businessProfileData] = await Promise.all([
          recentReceipt.json(),
          userProfile.json()
        ]);

        setReceipt((ReceiptData as ApiResponse).data);
        setBusinessProfile(businessProfileData);
      } catch (err: any) {
        setError(err instanceof Error ? err.message : 'An error occurred');
        console.error('Error fetching data:', err);
      } finally {
        setLoading(false);
      }
    };

    fetchReceipt();
  }, []);

  // Daily Seller Fetch — same endpoint/logic as Receipt.tsx, keyed by the receipt's date.
  // NEW (seller): only a FALLBACK for older receipts that have no stamped seller.
  // When the receipt carries its own seller name we skip the lookup entirely.
  useEffect(() => {
    if (!receipt) return;
    if (receipt.seller) return; // NEW (seller): stamped name wins, no lookup needed

    const fetchDailySeller = async () => {
      try {
        const token = localStorage.getItem('token');
        const formattedDate = new Date(receipt.createdAt || new Date()).toISOString().split('T')[0];
        const response = await fetch(`${import.meta.env.VITE_AUTH_SERVICE_URL}api/daily-seller/${formattedDate}`, {
          headers: { 'Authorization': `Bearer ${token}` },
          credentials: 'include'
        });
        if (response.ok) {
          setSeller(await response.json());
        } else {
          setSeller(null);
        }
      } catch (err) {
        console.warn('Seller fetch failed — using fallback');
        setSeller(null);
      }
    };

    fetchDailySeller();
  }, [receipt?.createdAt, receipt?.seller]);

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

  const stopQRScanner = () => {
    if (videoRef.current && videoRef.current.srcObject) {
      const stream = videoRef.current.srcObject as MediaStream;
      stream.getTracks().forEach(track => track.stop());
      videoRef.current.srcObject = null;
    }
    if (animationFrameId) cancelAnimationFrame(animationFrameId);
  };

  const scanQRCode = () => {
    if (videoRef.current && canvasRef.current) {
      const canvas = canvasRef.current;
      const context = canvas.getContext('2d');
      if (context && videoRef.current.readyState === videoRef.current.HAVE_ENOUGH_DATA) {
        canvas.width = videoRef.current.videoWidth;
        canvas.height = videoRef.current.videoHeight;
        context.drawImage(videoRef.current, 0, 0, canvas.width, canvas.height);
        const imageData = context.getImageData(0, 0, canvas.width, canvas.height);
        const code = jsQR(imageData.data, imageData.width, imageData.height, { inversionAttempts: 'dontInvert' });

        if (code) {
          setScannedUrl(code.data);
          stopQRScanner();
          playBeep();
          toast.success('QR code scanned successfully!');
        } else {
          animationFrameId = requestAnimationFrame(scanQRCode);
        }
      } else {
        animationFrameId = requestAnimationFrame(scanQRCode);
      }
    }
  };

  // NEW (seller): seller-name priority:
  // 1) name stamped on the receipt at sale time  2) daily-seller lookup (older receipts only)
  // 3) business name  4) 'Unknown Seller'
  const getSellerName = () =>
    receipt?.seller || seller?.name || businessProfile?.nameOfBusiness || 'Unknown Seller';

  const handleQRCode = async () => {
    try {
      const htmlContent = generateHTMLContent();
      if (!htmlContent) throw new Error('No receipt content to send');

      const requestData = {
        receiptsNumber: receipt?.receiptsNumber,
        items: receipt?.items || [],
        subtotal: receipt?.subtotal,
        discount: receipt?.discount,
        vat: receipt?.vat,
        vatEnabled: receipt?.vatEnabled !== false, // NEW
        total: receipt?.total,
        cashPaid: receipt?.cashPaid,
        change: receipt?.change,
        paymentMethod: receipt?.paymentMethod, // NEW
        payments: receipt?.payments || [], // NEW
        createdAt: receipt?.createdAt,
        htmlContent,
        sellerName: getSellerName(),
        customer: receipt?.laybuy?.customer,
        policyClause, // NEW (policy)
        companyInfo: {
          nameOfBusiness: businessProfile?.nameOfBusiness,
          emailBusiness: businessProfile?.emailBusiness,
          businessPhone: businessProfile?.businessPhone,
          profilePicture: businessProfile?.profilePicture
        }
      };
  const token=localStorage.getItem('token')
      const response = await fetch(`${import.meta.env.VITE_CATEGORY_RECEIPTS_SERVICE_URL}api/generate-qr`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
        body: JSON.stringify(requestData)
      });

      const res = await response.json();
      if (res.success) {
        setQRCodeData({ qrCodeBase64: res.data.qrCodeBase64, downloadUrl: res.data.downloadUrl });
        setIsQRModalOpen(true);
        startQRScanner();
        toast.success('QR code generated successfully!');
      } else {
        throw new Error(res.error || 'Failed to generate QR code');
      }
    } catch (error) {
      console.error('Error generating QR code:', error);
      toast.error('Failed to generate QR code');
    }
  };

  const closeQRModal = () => {
    setIsQRModalOpen(false);
    setScannedUrl(null);
    setQRCodeData(null);
    stopQRScanner();
  };

  useEffect(() => {
    if (shouldPrint) {
      window.print();
      setShouldPrint(false);
    }
  }, [shouldPrint]);

  // CHANGE 3: guard handleSendSMS with limit check
  const handleSendSMS = () => {
    if (isLimitReached) {
      toast.error(
        `Daily SMS limit reached (10/10). Resets in ${timeUntilReset}.`,
        { autoClose: 5000 }
      );
      return;
    }
    setIsSMSModalOpen(true);
  };

  const handleWhatsAppModalOpen = () => setIsWhatsAppModalOpen(true);
  const handleEmailButtonClick = () => setIsEmailModalOpen(true);

  const handleReceiverModalSubmit = (name: string) => {
    setReceiverName(name);
    setShouldPrint(true);
    setIsReceiverModalOpen(false);
  };

  const handleReceiverModalClose = () => {
    setIsReceiverModalOpen(false);
    setShouldPrint(true);
  };

  const WhatsAppModalclose = () => setIsWhatsAppModalOpen(false);

  // NEW: derived lay-buy helpers, used both live and in the generated send-out HTML
  const isLaybuy = receipt?.saleType === 'laybuy';
  const laybuyBadgeClass = (r: ReceiptData | null) => {
    if (!r?.laybuy) return styles.laybuyBadge;
    if (r.laybuy.status === 'completed') return `${styles.laybuyBadge} ${styles.laybuyBadgePaid}`;
    if (new Date(r.laybuy.dueDate) < new Date()) return `${styles.laybuyBadge} ${styles.laybuyBadgeOverdue}`;
    return styles.laybuyBadge;
  };
  const laybuyBadgeLabel = (r: ReceiptData | null) => {
    if (!r?.laybuy) return 'LAY-BUY';
    return r.laybuy.status === 'completed' ? 'LAY-BUY — PAID IN FULL' : 'LAY-BUY';
  };

  // NEW: a normal sale paid with more than one method lists each payment on the receipt
  const salePayments: SalePayment[] = !isLaybuy ? (receipt?.payments ?? []) : [];
  const isSplit = salePayments.length > 1;
  const renderCustomer = () => {
    const c = receipt?.laybuy?.customer;
    if (!isLaybuy || !c || !(c.name || c.idNumber || c.phone)) return null;
    return (
      <div className={styles.receiptHeader}>
        {c.name && <h4>Customer: {c.name}</h4>}
        {c.idNumber && <h4>ID / Passport: {c.idNumber}</h4>}
        {c.phone && <h4>Phone: {c.phone}</h4>}
      </div>
    );
  };
  // NEW: the "Paid" part of the totals. A split sale shows one line per method;
  // every other receipt keeps the single "Paid" line exactly as before.
  const renderPaidRows = (r: ReceiptData) => {
    if (isSplit) {
      return (
        <>
          {salePayments.map((p, i) => (
            <div key={`pay-${i}`} className={styles.cashPaid}>
              <h4>Paid by {p.method}</h4>
              <div className={styles.paidAmount}>{formatDecimalCurrency(p.amount, currency)}</div>
            </div>
          ))}
        </>
      );
    }
    return (
      <div className={styles.cashPaid}>
        <h4>Paid</h4>
        <div className={styles.paidAmount}>{formatDecimalCurrency(r.cashPaid, currency)}</div>
      </div>
    );
  };

  // NEW: record an installment payment against this lay-buy
  const handleAddPayment = async () => {
    if (!receipt) return;
    const amount = Number(paymentAmount);

    if (!amount || amount <= 0) {
      toast.warning('Enter a valid payment amount');
      return;
    }

    setSubmittingPayment(true);
    try {
      const token = localStorage.getItem('token');
      const response = await fetch(`${import.meta.env.VITE_CATEGORY_RECEIPTS_SERVICE_URL}api/laybuys/${receipt._id}/pay`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        credentials: 'include',
        // CHANGED: the server requires the method the installment was paid with
        body: JSON.stringify({ amount, method: paymentMethodChoice })
      });

      const data = await response.json();

      if (data.success) {
        setReceipt(data.data);
        setPaymentAmount('');
        toast.success(
          data.data.laybuy?.status === 'completed'
            ? 'Lay-buy fully paid off!'
            : 'Payment recorded'
        );
      } else {
        toast.error(data.message || 'Failed to record payment');
      }
    } catch (err: any) {
      console.error('Add lay-buy payment error:', err);
      toast.error('Failed to record payment');
    } finally {
      setSubmittingPayment(false);
    }
  };

  const generateHTMLContent = () => {
    if (!receipt) return '';
    return ReactDOMServer.renderToString(
      <div className={styles.wrapper}>
        <div className={styles.addressPlusLogo}>
          <img src={businessProfile?.profilePicture} alt="TeX-Technology logo" className={styles.logo} />
          <div className={styles.text}>
            <h4>{businessProfile?.nameOfBusiness}</h4>
            <h4>{businessProfile?.emailBusiness}</h4>
            <h4>{businessProfile?.businessPhone}</h4>
          </div>
          <h4>{receipt?.receiptsNumber}</h4>
        </div>

        <div className={styles.receiptHeader}>
          <div className={styles.receiptTitleRow}>
            <h3>SALES RECEIPT</h3>
            {/* NEW: lay-buy badge on the customer-facing copy */}
            {isLaybuy && <span className={laybuyBadgeClass(receipt)}>{laybuyBadgeLabel(receipt)}</span>}
          </div>
          <h4>Date: {new Date(receipt.createdAt).toLocaleDateString()}</h4>
          {receiverName && <h4>Receiver: {receiverName}</h4>}
        </div>
        {renderCustomer()}

        <div className={styles.items}>
          <h4>Product</h4>
          <h4>Qty</h4>
          <h4>Price</h4>
          <h4>Total</h4>
        </div>

        {receipt.items && receipt.items.length > 0 ? (
          <div className={styles.itemsContainer}>
            {receipt.items.map((item, index) => (
              <div key={item._id || `item-${index}`} className={styles.contentsOfReceipts}>
                <div className={styles.productName}>{item.name}</div>
                <div className={styles.quantity}>{item.quantity}</div>
                <div className={styles.unit}>{formatDecimalCurrency(item.price, currency)}</div>
                <div className={styles.price}>{formatDecimalCurrency(item.totalPrice, currency)}</div>
              </div>
            ))}
          </div>
        ) : (
          <p className={styles.noProducts}>No products found.</p>
        )}

        <div className={styles.divider}></div>

        <div className={styles.adding}>
          <div className={styles.total}>
            <h4 className={styles.totalHeader}>Subtotal</h4>
            <div className={styles.totalAmount}>{formatDecimalCurrency(receipt.subtotal, currency)}</div>
          </div>

          {receipt.discount > 0 && (
            <div className={styles.total}>
              <h4 className={styles.totalHeader}>Discount</h4>
              <div className={styles.totalAmount}>-{formatDecimalCurrency(receipt.discount, currency)}</div>
            </div>
          )}

          {receipt.vatEnabled !== false && (
            <div className={styles.total}>
              <h4 className={styles.totalHeader}>VAT (14%)</h4>
              <div className={styles.totalAmount}>{formatDecimalCurrency(receipt.vat, currency)}</div>
            </div>
          )}

          <div className={styles.total}>
            <h4 className={styles.totalHeader}>Total</h4>
            <div className={styles.totalAmount}>{formatDecimalCurrency(receipt.total, currency)}</div>
          </div>

          {/* CHANGED: one line per method for a split sale, the usual single "Paid" line otherwise */}
          {renderPaidRows(receipt)}

          {/* NEW: lay-buy shows balance remaining + due date instead of "change" */}
          {isLaybuy && receipt.laybuy ? (
            <>
              <div className={styles.balance}>
                <h4>Balance Remaining</h4>
                <div className={styles.balanceAmount}>{formatDecimalCurrency(receipt.laybuy.balanceRemaining, currency)}</div>
              </div>
              <div className={styles.balance}>
                <h4>Due Date</h4>
                <div className={styles.balanceAmount}>{new Date(receipt.laybuy.dueDate).toLocaleDateString()}</div>
              </div>
            </>
          ) : (
            <div className={styles.balance}>
              <h4>{isSplit ? 'Change' : 'Balance'}</h4>
              <div className={styles.balanceAmount}>{formatDecimalCurrency(receipt.change, currency)}</div>
            </div>
          )}
        </div>

        <div className={styles.security}>
          <h4>RefNo.{receipt._id.substring(0, 8)}</h4>
          <h4>Seller: {getSellerName()}</h4>
        </div>

        {/* NEW (policy): refund / liability clause on the send-out copy */}
        {policyClause && (
          <div className={styles.policy}>
            <p className={styles.policyTitle}>Refund &amp; Returns Policy</p>
            <p className={styles.policyText}>{policyClause}</p>
          </div>
        )}

        <div className={styles.footer}>
          <p className={styles.tag}>Powered by Aselar, a TeX product.</p>
          <p className={styles.thankYou}>Thank you for your business!</p>
        </div>
      </div>
    );
  };

  const handleEmailModalSubmit = async (customerEmail: string) => {
    try {
      const htmlContent = generateHTMLContent();
      if (!htmlContent) throw new Error("No receipt content available");
    const token=localStorage.getItem('token') 
      const response = await fetch(`${import.meta.env.VITE_CATEGORY_RECEIPTS_SERVICE_URL}api/email-receipt`, {
        method: 'POST',
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${token}`
        },
        credentials: 'include',
        body: JSON.stringify({
          email: customerEmail,
          receiptsNumber: receipt?.receiptsNumber,
          items: receipt?.items || [],
          subtotal: receipt?.subtotal,
          discount: receipt?.discount,
          vat: receipt?.vat,
          vatEnabled: receipt?.vatEnabled !== false, // NEW
          total: receipt?.total,
          cashPaid: receipt?.cashPaid,
          change: receipt?.change,
          
          paymentMethod: receipt?.paymentMethod, // NEW
          payments: receipt?.payments || [], // NEW
          createdAt: receipt?.createdAt,
          htmlContent,
          sellerName: getSellerName(),
          customer: receipt?.laybuy?.customer,
          policyClause, // NEW (policy)
          companyInfo: {
            nameOfBusiness: businessProfile?.nameOfBusiness,
            emailBusiness: businessProfile?.emailBusiness,
            businessPhone: businessProfile?.businessPhone,
            profilePicture: businessProfile?.profilePicture
          }
        })
      });

      const data = await response.json();

      if (data.success) {
        playBeep();
        toast.success(`Receipt sent successfully to ${customerEmail}`);
      } else {
        toast.error(data.error || 'Failed to send email');
      }
    } catch (error: any) {
      console.error('Email Error:', error);
      toast.error('Failed to send email receipt');
    }
  };

  // CHANGE 4: recordSMS() called before the fetch — blocks if limit hit
  const handleSMSModalSubmit = async (phoneNumber: string, countryCode: CountryCode) => {
    const allowed = recordSMS();
    if (!allowed) {
      toast.error(
        `Daily SMS limit reached (10/10). Resets in ${timeUntilReset}.`,
        { autoClose: 5000 }
      );
      setIsSMSModalOpen(false);
      return;
    }

    try {
      const htmlContent = generateHTMLContent();
      if (!htmlContent) throw new Error("No receipts data available");
  const token=localStorage.getItem('token')
      const response = await fetch(`${import.meta.env.VITE_CATEGORY_RECEIPTS_SERVICE_URL}api/sms-receipt`, {
        method: 'POST',
         headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${token}`
        },
        credentials: 'include',
        body: JSON.stringify({
          phoneNumber,
          receiptsNumber: receipt?.receiptsNumber,
          items: receipt?.items || [],
          subtotal: receipt?.subtotal,
          discount: receipt?.discount,
          vat: receipt?.vat,
          vatEnabled: receipt?.vatEnabled !== false, // NEW
          total: receipt?.total,
          cashPaid: receipt?.cashPaid,
          countryCode: countryCode || 'BW', // Default to 'BW' if not provided
          change: receipt?.change,
          
          paymentMethod: receipt?.paymentMethod, // NEW
          payments: receipt?.payments || [], // NEW
          createdAt: receipt?.createdAt,
          htmlContent,
          sellerName: getSellerName(),
          customer: receipt?.laybuy?.customer,
          policyClause, // NEW (policy)
          companyInfo: {
            nameOfBusiness: businessProfile?.nameOfBusiness,
            emailBusiness: businessProfile?.emailBusiness,
            businessPhone: businessProfile?.businessPhone,
            profilePicture: businessProfile?.profilePicture
          }
        })
      });

      const data = await response.json();
      if (data.success) {
        playBeep();
        toast.success('Receipt PDF created and SMS sent successfully!');
      } else {
        toast.error(data.message || 'Failed to send SMS.');
      }
    } catch (error: any) {
      toast.error(error.message || 'An error occurred while processing your request.');
    } finally {
      setIsSMSModalOpen(false);
    }
  };

  const handleWhatsAppModalSubmit = async (phoneNumber: string) => {
    try {
      const htmlContent = generateHTMLContent();
      if (!htmlContent) throw new Error("No receipts data available");
   const token=localStorage.getItem('token')
      const response = await fetch(`${import.meta.env.VITE_CATEGORY_RECEIPTS_SERVICE_URL}api/whatsapp-receipt`, {
        method: 'POST',
         headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${token}`
        },
        credentials: 'include',
        body: JSON.stringify({
          whatsappNumber: phoneNumber,
          receiptsNumber: receipt?.receiptsNumber,
          items: receipt?.items || [],
          subtotal: receipt?.subtotal,
          discount: receipt?.discount,
          
          vat: receipt?.vat,
          vatEnabled: receipt?.vatEnabled !== false, // NEW
          total: receipt?.total,
          cashPaid: receipt?.cashPaid,
          change: receipt?.change,
          paymentMethod: receipt?.paymentMethod, // NEW
          payments: receipt?.payments || [], // NEW
          createdAt: receipt?.createdAt,
          htmlContent,
          sellerName: getSellerName(),
          customer: receipt?.laybuy?.customer,
          policyClause, // NEW (policy)
          companyInfo: {
            nameOfBusiness: businessProfile?.nameOfBusiness,
            emailBusiness: businessProfile?.emailBusiness,
            businessPhone: businessProfile?.businessPhone,
            profilePicture: businessProfile?.profilePicture
          }
        })
      });

      const data = await response.json();
      if (data.success) {
        playBeep();
        toast.success('Receipt sent successfully via WhatsApp!');
      } else {
        toast.error(data.message || 'Failed to send WhatsApp.');
      }
    } catch (error: any) {
      toast.error(error.message || 'An error occurred while processing your request.');
    } finally {
      setIsWhatsAppModalOpen(false);
    }
  };

  const handleSMSModalClose = () => setIsSMSModalOpen(false);

  if (loading) return <div className={styles.loadingContainer}><div className={styles.loadingSpinner}></div><p>Loading receipt details...</p></div>;
  if (error) return <div className={styles.errorContainer}><div className={styles.errorIcon}>⚠️</div><p>Error: {error}</p><button onClick={() => window.location.reload()} className={styles.retryButton}>Try Again</button></div>;
  if (!receipt) return <div className={styles.noDataContainer}><p>No receipt data available.</p><button onClick={() => window.location.reload()} className={styles.retryButton}>Refresh</button></div>;

  return (
    <div className={styles.cover}>
      <div id="receipt-for-pdf" className={styles.wrapper}>
        <div className={styles.addressPlusLogo}>
          <img src={businessProfile?.profilePicture} alt="TeX-Technology logo" className={styles.logo} />
          <div className={styles.text}>
            <h4>{businessProfile?.nameOfBusiness}</h4>
            <h4>{businessProfile?.emailBusiness}</h4>
            <h4>{businessProfile?.businessPhone}</h4>
          </div>
        </div>

        <div className={styles.receiptHeader}>
          <div className={styles.receiptTitleRow}>
            <h3>SALES RECEIPT</h3>
            {/* NEW: lay-buy badge — orange while active, red once overdue, green once paid off */}
            {isLaybuy && <span className={laybuyBadgeClass(receipt)}>{laybuyBadgeLabel(receipt)}</span>}
          </div>
          <h4>Date: {new Date(receipt.createdAt).toLocaleDateString()}</h4>
          {receiverName && <h4>Receiver: {receiverName}</h4>}
        </div>
         {renderCustomer()}
        <div className={styles.items}>
          <h4>Product</h4>
          <h4>Qty</h4>
          <h4>Price</h4>
          <h4>Total</h4>
        </div>

        {receipt.items && receipt.items.length > 0 ? (
          <div className={styles.itemsContainer}>
            {receipt.items.map((item, index) => (
              <div key={item._id || `item-${index}`} className={styles.contentsOfReceipts}>
                <div className={styles.productName}>{item.name}</div>
                <div className={styles.quantity}>{item.quantity}</div>
                <div className={styles.unit}>{formatDecimalCurrency(item.price, currency)}</div>
                <div className={styles.price}>{formatDecimalCurrency(item.totalPrice, currency)}</div>
              </div>
            ))}
          </div>
        ) : (
          <p className={styles.noProducts}>No products found.</p>
        )}

        <div className={styles.divider}></div>

        <div className={styles.adding}>
          <div className={styles.total}>
            <h4 className={styles.totalHeader}>Subtotal</h4>
            <div className={styles.totalAmount}>{formatDecimalCurrency(receipt.subtotal, currency)}</div>
          </div>

          {receipt.discount > 0 && (
            <div className={styles.total}>
              <h4 className={styles.totalHeader}>Discount</h4>
              <div className={styles.totalAmount}>-{formatDecimalCurrency(receipt.discount, currency)}</div>
            </div>
          )}

          {receipt.vatEnabled !== false && (
            <div className={styles.total}>
              <h4 className={styles.totalHeader}>VAT (14%)</h4>
              <div className={styles.totalAmount}>{formatDecimalCurrency(receipt.vat, currency)}</div>
            </div>
          )}

          <div className={styles.total}>
            <h4 className={styles.totalHeader}>Total</h4>
            <div className={styles.totalAmount}>{formatDecimalCurrency(receipt.total, currency)}</div>
          </div>

          {/* CHANGED: one line per method for a split sale, the usual single "Paid" line otherwise */}
          {renderPaidRows(receipt)}

          {/* NEW: lay-buy shows balance remaining + due date instead of "change" */}
          {isLaybuy && receipt.laybuy ? (
            <>
              <div className={styles.balance}>
                <h4>Balance Remaining</h4>
                <div className={styles.balanceAmount}>{formatDecimalCurrency(receipt.laybuy.balanceRemaining, currency)}</div>
              </div>
              <div className={styles.balance}>
                <h4>Due Date</h4>
                <div className={styles.balanceAmount}>{new Date(receipt.laybuy.dueDate).toLocaleDateString()}</div>
              </div>
            </>
          ) : (
            <div className={styles.balance}>
              <h4>{isSplit ? 'Change' : 'Balance'}</h4>
              <div className={styles.balanceAmount}>{formatDecimalCurrency(receipt.change, currency)}</div>
            </div>
          )}
        </div>

        <div className={styles.security}>
          <h4>RefNo.{receipt._id.substring(0, 8)}</h4>
          <h4>Seller: {getSellerName()}</h4>
        </div>

        {/* NEW (policy): refund / liability clause on the on-screen / printed receipt */}
        {policyClause && (
          <div className={styles.policy}>
            <p className={styles.policyTitle}>Refund &amp; Returns Policy</p>
            <p className={styles.policyText}>{policyClause}</p>
          </div>
        )}

        <div className={styles.footer}>
          <p className={styles.tag}>Powered by Aselar, a TeX product.</p>
          <p className={styles.thankYou}>Thank you for your business!</p>
        </div>
      </div>

      {/* NEW: installment payment recording — lives outside the printable receipt itself */}
      {isLaybuy && receipt.laybuy && receipt.laybuy.status !== 'completed' && receipt.laybuy.status !== 'cancelled' && receipt.laybuy.status !== 'forfeited' && (
        <div className={styles.laybuyPaymentSection}>
          <h4>Record a lay-buy payment</h4>
          <div className={styles.laybuyPaymentRow}>
            <input
              type="number"
              min="0"
              step="0.01"
              value={paymentAmount}
              onChange={(e) => setPaymentAmount(e.target.value)}
              placeholder="Amount paid"
              className={styles.laybuyPaymentInput}
            />
            {/* NEW: how this installment was paid */}
            <select
              value={paymentMethodChoice}
              onChange={(e) => setPaymentMethodChoice(e.target.value)}
              className={styles.laybuyPaymentInput}
              aria-label="Payment method"
            >
              {PAYMENT_METHODS.map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </select>
            <button
              onClick={handleAddPayment}
              disabled={submittingPayment}
              className={styles.laybuyPaymentButton}
            >
              {submittingPayment ? 'Recording...' : 'Add Payment'}
            </button>
          </div>
        </div>
      )}
      {isLaybuy && receipt.laybuy?.status === 'completed' && (
        <div className={styles.laybuyPaidMessage}>✅ This lay-buy has been paid in full.</div>
      )}

      <div className={styles.actions}>
        {/* CHANGE 5: SMS button shows remaining count and disables at limit */}
        <button
          className={styles.pdfButton}
          onClick={handleSendSMS}
          disabled={isLimitReached}
          title={
            isLimitReached
              ? `Daily SMS limit reached. Resets in ${timeUntilReset}`
              : `${remainingSMS} SMS remaining today`
          }
        >
          {isLimitReached
            ? `SMS (Limit reached)`
            : remainingSMS <= 5
            ? `SMS (${remainingSMS} left)`
            : 'SMS'}
        </button>
        <button className={styles.smsButton} onClick={handleWhatsAppModalOpen}>Whatsapp</button>
        <button className={styles.smsButton} onClick={handleQRCode}>Scan QR code</button>
        <button className={styles.printButton} onClick={handleEmailButtonClick}>Email</button>
      </div>

      <ReceiverModal isOpen={isReceiverModalOpen} onClose={handleReceiverModalClose} onSubmit={handleReceiverModalSubmit} />
      <SMSModal isOpen={isSMSModalOpen} onClose={handleSMSModalClose} onSubmit={handleSMSModalSubmit} />
      <QuoteWhatsAppModal isOpen={isWhatsAppModalOpen} onClose={WhatsAppModalclose} onSubmit={handleWhatsAppModalSubmit} />

      <EmailModal
        isOpen={isEmailModalOpen}
        onClose={() => setIsEmailModalOpen(false)}
        onSubmit={handleEmailModalSubmit}
      />

      <Modal isOpen={isQRModalOpen} onRequestClose={closeQRModal} style={{ content: { top: '50%', left: '50%', transform: 'translate(-50%, -50%)', width: '80%', maxWidth: '800px', padding: '20px', borderRadius: '8px' } }}>
        <h2>QR Code Scanner & Viewer</h2>
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '20px' }}>
          {qrCodeData && (
            <div style={{ textAlign: 'center' }}>
              <h3>Scan this QR code with your mobile device</h3>
              <img src={qrCodeData.qrCodeBase64} alt="QR Code" style={{ width: '200px', height: '200px', margin: '10px 0' }} />
              <a href={qrCodeData.downloadUrl} download="receipt.pdf" style={{ display: 'block', marginTop: '10px', color: '#007bff' }}>Direct Download PDF</a>
            </div>
          )}
          <div style={{ textAlign: 'center' }}>
            <h3>Scan a QR code with your camera</h3>
            <video ref={videoRef} style={{ width: '100%', maxWidth: '400px', border: '1px solid #ccc' }} />
            <canvas ref={canvasRef} style={{ display: 'none' }} />
          </div>
          {scannedUrl && (
            <div style={{ textAlign: 'center' }}>
              <h3>PDF Preview</h3>
              <embed src={scannedUrl} type="application/pdf" width="100%" height="400px" style={{ border: '1px solid #ccc', marginTop: '10px' }} />
              <a href={scannedUrl} download="receipt.pdf" style={{ display: 'block', marginTop: '10px', color: '#007bff' }}>Download Scanned PDF</a>
            </div>
          )}
          <button onClick={closeQRModal} style={{ marginTop: '20px', padding: '10px 20px', background: '#dc3545', color: '#fff', border: 'none', borderRadius: '4px', cursor: 'pointer' }}>Close</button>
        </div>
      </Modal>
    </div>
  );
};

export default DetailedReceipt;