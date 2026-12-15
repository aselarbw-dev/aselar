import React, { useState, useEffect, useRef, useMemo } from 'react';
import { Link } from 'react-router-dom';
import axios from 'axios';
import { toast } from 'react-toastify';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { 
  faTrash,
  faTimes,
  faExclamationTriangle,
  faDownload,
  faCalculator
} from '@fortawesome/free-solid-svg-icons';
import { ClipLoader } from 'react-spinners';
import jsPDF from 'jspdf';
import 'jspdf-autotable';
import styles from './AllReceipts.module.css';

// NEW: receipts shown per page (paging now happens in the browser)
const PAGE_SIZE = 8;

interface ReceiptItem {
  field1: number;
  field2: number | string;
  field3: string;
  field4: string;
  _id: string;
}

interface Company {
  name: string;
  logo: string;
  address1: string;
  address2: string;
  email: string;
  location: string;
}

interface ReceiptData {
  _id: string;
  inputs: ReceiptItem[];
  grandTotal: string;
  change: string;
  cash: string;
  date?: string;
  createdAt?: string;
  company?: Company;
  refNo?: string;
  seller?: string;
  receiptsNumber?: string; // NEW: the number printed on the receipt, e.g. RC-1A2B3C4D
  paymentMethod?: string; // NEW: Cash, Swiped... (missing on older receipts)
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
}

// NEW: one line in a summary table
interface SummaryRow {
  label: string;
  detail: string;
  amount: number;
}

// NEW: safe number from the string/number values coming back from the API
const num = (v: unknown): number => parseFloat(String(v ?? 0)) || 0;

// NEW: 3 -> "3", 2.5 -> "2.50"
const fmtQty = (n: number): string => (n % 1 === 0 ? String(n) : n.toFixed(2));

// NEW: the same date key the receipt loader uses to look up the daily seller
const sellerDateKey = (r: ReceiptData): string => {
  try {
    return new Date(r.date || r.createdAt || new Date()).toISOString().split('T')[0];
  } catch {
    return '';
  }
};

interface DeleteModalProps {
  isOpen: boolean;
  receiptId: string;
  onConfirm: () => void;
  onCancel: () => void;
  isDeleting: boolean;
}

const DeleteConfirmationModal: React.FC<DeleteModalProps> = ({
  isOpen,
  receiptId,
  onConfirm,
  onCancel,
  isDeleting
}) => {
  if (!isOpen) return null;

  return (
    <div className={styles.modalOverlay} onClick={onCancel}>
      <div className={styles.modal} onClick={(e) => e.stopPropagation()}>
        <div className={styles.modalHeader}>
          <FontAwesomeIcon icon={faExclamationTriangle} className={styles.warningIcon} />
          <h3>Confirm Deletion</h3>
          <button className={styles.closeButton} onClick={onCancel}>
            <FontAwesomeIcon icon={faTimes} />
          </button>
        </div>
        <div className={styles.modalBody}>
          <p>Are you sure you want to delete this receipt?</p>
          <p className={styles.receiptId}>Receipt ID: {receiptId.slice(-8)}</p>
          <p className={styles.warningText}>This action cannot be undone.</p>
        </div>
        <div className={styles.modalFooter}>
          <button className={styles.cancelButton} onClick={onCancel} disabled={isDeleting}>
            Cancel
          </button>
          <button className={styles.deleteButton} onClick={onConfirm} disabled={isDeleting}>
            {isDeleting ? (
              <>
                <ClipLoader size={16} color="#fff" />
                <span>Deleting...</span>
              </>
            ) : (
              <>
                <FontAwesomeIcon icon={faTrash} />
                <span>Delete Receipt</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};

// NEW: a titled table used for sales by seller / by method / items sold
interface SummaryTableProps {
  title: string;
  labelHeader: string;
  detailHeader: string;
  rows: SummaryRow[];
}

const SummaryTable: React.FC<SummaryTableProps> = ({ title, labelHeader, detailHeader, rows }) => (
  <div className={styles.summarySection}>
    <h4 className={styles.summaryTitle}>{title}</h4>
    {rows.length === 0 ? (
      <p className={styles.summaryEmpty}>Nothing to show.</p>
    ) : (
      <table className={styles.summaryTable}>
        <thead>
          <tr>
            <th>{labelHeader}</th>
            <th>{detailHeader}</th>
            <th className={styles.numCell}>Amount (BWP)</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.label}>
              <td>{row.label}</td>
              <td>{row.detail}</td>
              <td className={styles.numCell}>{row.amount.toFixed(2)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    )}
  </div>
);

interface SummaryModalProps {
  isOpen: boolean;
  onClose: () => void;
  receiptCount: number;
  totalSales: number;
  totalReceived: number;
  bySeller: SummaryRow[];
  byMethod: SummaryRow[];
  items: SummaryRow[];
  pendingSellers: number;
  filtersActive: boolean;
}

const SummaryModal: React.FC<SummaryModalProps> = ({
  isOpen,
  onClose,
  receiptCount,
  totalSales,
  totalReceived,
  bySeller,
  byMethod,
  items,
  pendingSellers,
  filtersActive
}) => {
  if (!isOpen) return null;

  return (
    <div className={styles.modalOverlay} onClick={onClose}>
      <div className={`${styles.modal} ${styles.modalWide}`} onClick={(e) => e.stopPropagation()}>
        <div className={styles.modalHeader}>
          <FontAwesomeIcon icon={faCalculator} className={styles.warningIcon} />
          <h3>Sales Summary</h3>
          <button className={styles.closeButton} onClick={onClose}>
            <FontAwesomeIcon icon={faTimes} />
          </button>
        </div>
        <div className={`${styles.modalBody} ${styles.summaryBody}`}>
          <div className={styles.totalsPanel}>
            <div className={styles.totalsPanelItem}>
              <span className={styles.totalsPanelLabel}>Total Receipts</span>
              <span className={styles.totalsPanelValue}>{receiptCount}</span>
            </div>
            <div className={styles.totalsPanelItem}>
              <span className={styles.totalsPanelLabel}>Total Sales (BWP)</span>
              <span className={styles.totalsPanelValue}>{totalSales.toFixed(2)}</span>
            </div>
            <div className={styles.totalsPanelItem}>
              <span className={styles.totalsPanelLabel}>Total Received (BWP)</span>
              <span className={styles.totalsPanelValue}>{totalReceived.toFixed(2)}</span>
            </div>
          </div>

          <p className={styles.summaryNote}>
            {filtersActive
              ? 'Based on all receipts that match your filters, not just this page.'
              : 'Based on all receipts on record, not just this page.'}
          </p>
          {pendingSellers > 0 && (
            <p className={styles.summaryNote}>Looking up sellers for {pendingSellers} more day(s)…</p>
          )}

          <SummaryTable title="Sales by seller" labelHeader="Seller" detailHeader="Receipts" rows={bySeller} />
          <SummaryTable title="Sales by payment method" labelHeader="Method" detailHeader="Receipts" rows={byMethod} />
          <SummaryTable title="Items sold" labelHeader="Item" detailHeader="Quantity" rows={items} />

          <p className={styles.summaryNote}>
            Item amounts are line values before VAT and discounts, so they will not add up to Total Sales.
          </p>
        </div>
      </div>
    </div>
  );
};

const AllReceipts: React.FC = () => {
  // CHANGED: all receipts are loaded once; filtering, paging and totals happen in the browser
  const [allReceipts, setAllReceipts] = useState<ReceiptData[]>([]);
  const [businessData, setBusinessData] = useState<BusinessData | null>(null);
  const [profileData, setProfileData] = useState<ProfileData | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleteModal, setDeleteModal] = useState<{
    isOpen: boolean;
    receiptId: string;
    receiptName: string;
  }>({
    isOpen: false,
    receiptId: '',
    receiptName: ''
  });

  // NEW: filters
  const [searchTerm, setSearchTerm] = useState<string>('');
  const [dateFrom, setDateFrom] = useState<string>('');
  const [dateTo, setDateTo] = useState<string>('');

  // Sales summary modal
  const [summaryOpen, setSummaryOpen] = useState<boolean>(false);

  // NEW: daily seller per date (undefined = not looked up yet, null = looked up, none on record)
  const [sellerByDate, setSellerByDate] = useState<Record<string, string | null>>({});
  const requestedDates = useRef<Set<string>>(new Set());

  const receiptRefs = useRef<(HTMLDivElement | null)[]>([]);

  // Fetch business and profile data once on mount
  useEffect(() => {
    const fetchBusinessAndProfile = async () => {
      try {
        const token=localStorage.getItem('token');
        const [businessResponse, profileResponse] = await Promise.all([
          axios.get(`${import.meta.env.VITE_AUTH_SERVICE_URL}api/get-business`, {
            headers: { 'Content-Type': 'application/json', "Authorization": `Bearer ${token}` },
            withCredentials: true,
          }),
          axios.get(`${import.meta.env.VITE_AUTH_SERVICE_URL}api/profile`, {
            headers: { 'Content-Type': 'application/json', "Authorization": `Bearer ${token}` },
            withCredentials: true,
          })
        ]);

        setBusinessData(businessResponse.data);
        setProfileData(profileResponse.data);
      } catch (error) {
        console.error('Failed to fetch business/profile data:', error);
        toast.error('Failed to load business information');
      }
    };

    fetchBusinessAndProfile();
  }, []);

  // CHANGED: one fetch of every receipt (the backend returns them all anyway)
  const fetchReceipts = async () => {
    try {
      const response = await axios.get(`${import.meta.env.VITE_RECEIPT_BACKEND_SERVICE_URL}api/all-receipts`, {
        headers: { "Authorization": `Bearer ${localStorage.getItem('token')}` },
        params: { page: 1, limit: 10000 },
        withCredentials: true,
      });

      const data = response.data.receipts || response.data;
      setAllReceipts(Array.isArray(data) ? data : []);
    } catch (error: any) {
      if (error.response?.status === 404) {
        // the backend answers 404 when there are no receipts yet: that is an empty list, not an error
        setAllReceipts([]);
      } else {
        console.error(error);
        toast.error('Failed to fetch receipts');
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchReceipts();
  }, []);

  // NEW: looks up the daily seller (same endpoint the receipt loader uses) for dates not asked yet.
  // Each date is fetched once and cached; requests go out a few at a time.
  const loadSellers = async (dates: string[]) => {
    const token = localStorage.getItem('token');
    const missing = Array.from(new Set(dates)).filter((d) => d && !requestedDates.current.has(d));
    if (missing.length === 0) return;
    missing.forEach((d) => requestedDates.current.add(d));

    const BATCH_SIZE = 6;
    for (let i = 0; i < missing.length; i += BATCH_SIZE) {
      const batch = missing.slice(i, i + BATCH_SIZE);
      const results = await Promise.all(
        batch.map(async (d) => {
          try {
            const res = await axios.get(`${import.meta.env.VITE_AUTH_SERVICE_URL}api/daily-seller/${d}`, {
              headers: { "Authorization": `Bearer ${token}` },
              withCredentials: true,
            });
            return [d, (res.data?.name as string) || null] as const;
          } catch {
            return [d, null] as const; // no seller on record for that day (or lookup failed)
          }
        })
      );
      setSellerByDate((prev) => {
        const next = { ...prev };
        results.forEach(([d, name]) => {
          next[d] = name;
        });
        return next;
      });
    }
  };

  // NEW: filtered list (receipt number + date range)
  const filtersActive = searchTerm.trim() !== '' || dateFrom !== '' || dateTo !== '';

  const filteredReceipts = useMemo(() => {
    const term = searchTerm.trim().toLowerCase();
    const from = dateFrom ? new Date(`${dateFrom}T00:00:00`) : null;
    const to = dateTo ? new Date(`${dateTo}T23:59:59.999`) : null;

    return allReceipts.filter((r) => {
      if (term) {
        const number = (r.receiptsNumber || '').toLowerCase();
        const idTail = r._id.slice(-8).toLowerCase(); // older receipts without a number
        if (!number.includes(term) && !idTail.includes(term)) return false;
      }
      if (from || to) {
        const d = new Date(r.date || r.createdAt || '');
        if (isNaN(d.getTime())) return false;
        if (from && d < from) return false;
        if (to && d > to) return false;
      }
      return true;
    });
  }, [allReceipts, searchTerm, dateFrom, dateTo]);

  // NEW: paging in the browser
  const totalPages = Math.max(1, Math.ceil(filteredReceipts.length / PAGE_SIZE));

  const pageReceipts = useMemo(
    () => filteredReceipts.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE),
    [filteredReceipts, currentPage]
  );

  // a new search or date range starts again from page 1
  useEffect(() => {
    setCurrentPage(1);
  }, [searchTerm, dateFrom, dateTo]);

  // after a delete (or a filter) the current page may no longer exist
  useEffect(() => {
    if (currentPage > totalPages) setCurrentPage(totalPages);
  }, [currentPage, totalPages]);

  // NEW: look up the sellers for the receipts on screen
  useEffect(() => {
    loadSellers(pageReceipts.map(sellerDateKey));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageReceipts]);

  // NEW: same order as the receipt loader: the day's seller, then the business name
  const sellerFor = (r: ReceiptData): string =>
    sellerByDate[sellerDateKey(r)] || r.seller || profileData?.nameOfBusiness || 'Unknown Seller';

  // NEW: everything in the Sales Summary, worked out from the filtered receipts
  const summary = useMemo(() => {
    let totalSales = 0;
    let totalReceived = 0;
    const pendingDates = new Set<string>();

    type Bucket = { count: number; amount: number };
    const byMethod = new Map<string, Bucket>();
    const bySeller = new Map<string, Bucket>();
    const itemMap = new Map<string, { name: string; unit: string; qty: number; amount: number }>();

    const bump = (map: Map<string, Bucket>, key: string, amount: number) => {
      const cur = map.get(key) || { count: 0, amount: 0 };
      cur.count += 1;
      cur.amount += amount;
      map.set(key, cur);
    };

    filteredReceipts.forEach((r) => {
      const total = num(r.grandTotal);
      totalSales += total;
      totalReceived += num(r.cash);

      bump(byMethod, (r.paymentMethod || '').trim() || 'Not recorded', total);

      const dateKey = sellerDateKey(r);
      const seller = sellerByDate[dateKey];
      if (seller === undefined) {
        pendingDates.add(dateKey);
        bump(bySeller, 'Looking up seller…', total);
      } else {
        bump(bySeller, seller || 'No seller on record', total);
      }

      (r.inputs || []).forEach((item) => {
        const name = (item.field3 || '').trim() || 'Unnamed item';
        const rawUnit = (item.field4 || '').trim();
        const unit = rawUnit.toLowerCase() === 'na' ? '' : rawUnit;
        const key = `${name.toLowerCase()}|${unit.toLowerCase()}`;
        const qty = num(item.field1);
        const amount = qty * num(item.field2);
        const cur = itemMap.get(key) || { name, unit, qty: 0, amount: 0 };
        cur.qty += qty;
        cur.amount += amount;
        itemMap.set(key, cur);
      });
    });

    const toRows = (map: Map<string, Bucket>): SummaryRow[] =>
      Array.from(map.entries())
        .map(([label, v]) => ({
          label,
          detail: `${v.count} receipt${v.count === 1 ? '' : 's'}`,
          amount: v.amount,
        }))
        .sort((a, b) => b.amount - a.amount);

    const itemRows: SummaryRow[] = Array.from(itemMap.values())
      .map((v) => ({
        label: v.name,
        detail: `${fmtQty(v.qty)}${v.unit ? ` ${v.unit}` : ''}`,
        amount: v.amount,
      }))
      .sort((a, b) => b.amount - a.amount);

    return {
      totalSales,
      totalReceived,
      bySeller: toRows(bySeller),
      byMethod: toRows(byMethod),
      items: itemRows,
      pendingSellers: pendingDates.size,
    };
  }, [filteredReceipts, sellerByDate]);

  const handleShowSummary = () => {
    setSummaryOpen(true);
    loadSellers(filteredReceipts.map(sellerDateKey));
  };

  const clearFilters = () => {
    setSearchTerm('');
    setDateFrom('');
    setDateTo('');
  };

  // CHANGED: takes the seller name; the RefNo is the real receipt number
  const exportReceiptToPDF = (
    receipt: ReceiptData,
    profile: ProfileData | null,
    business: BusinessData | null,
    sellerName: string
  ) => {
    const doc = new jsPDF();
    
    // Company Header
    const companyName = profile?.nameOfBusiness || 'TeX-Technology Extreme';
    const logoUrl = profile?.profilePicture || '/default-logo.png';
    const address1 = business?.place || 'Plot 1234';
    const address2 = business?.businessDescription || 'Box 3456, Phakalane';
    const email = profile?.emailBusiness || 'tex@robotics.bw';
    const location = business?.businessNature || 'Fair Grounds';
    
    // Add logo if available (fetch and add as base64)
    if (logoUrl && logoUrl !== '/default-logo.png') {
      // For simplicity, assume logo is accessible; in production, fetch as base64
      doc.addImage(logoUrl, 'PNG', 14, 20, 30, 30);
    }
    
    doc.setFontSize(16);
    doc.text(companyName, 50, 25);
    doc.setFontSize(10);
    doc.text(address1, 50, 35);
    doc.text(address2, 50, 40);
    doc.text(email, 50, 45);
    doc.text(location, 50, 50);
    
    // Receipt Header
    doc.setFontSize(18);
    doc.text('SALES RECEIPT', 105, 70, { align: 'center' });
    const receiptDate = receipt.date || receipt.createdAt;
    if (receiptDate) {
      doc.setFontSize(12);
      doc.text(`Date: ${new Date(receiptDate).toLocaleDateString()}`, 105, 80, { align: 'center' });
    }
    doc.text(`Receipt ID: ${receipt._id.slice(-6)}`, 105, 85, { align: 'center' });
    
    // Items Table
    doc.setFontSize(14);
    doc.text('Product', 14, 100);
    doc.text('Qty', 80, 100);
    doc.text('Price (P)', 100, 100);
    doc.text('Unit', 140, 100);
    
    let yPosition = 105;
    receipt.inputs?.forEach((item) => {
      doc.setFontSize(10);
      doc.text(item.field3, 14, yPosition);
      doc.text(item.field1.toString(), 80, yPosition);
      doc.text(item.field4 === 'na' ? '-' : item.field4, 100, yPosition);
      doc.text(typeof item.field2 === 'string' ? item.field2 : item.field2.toFixed(2), 140, yPosition);
      yPosition += 7;
    });
    
    // Totals Section
    const totalY = yPosition + 10;
    doc.setDrawColor(0, 0, 0);
    doc.setLineWidth(0.5);
    doc.line(14, totalY - 2, 195, totalY - 2); // Divider line
    
    yPosition = totalY + 5;
    doc.setFontSize(12);
    doc.text(`Total-P: BWP ${parseFloat(receipt.grandTotal || '0').toFixed(2)}`, 140, yPosition, { align: 'right' });
    yPosition += 7;
    doc.text(`Paid-P: BWP ${parseFloat(receipt.cash || '0').toFixed(2)}`, 140, yPosition, { align: 'right' });
    yPosition += 7;
    doc.text(`Balance-P: BWP ${parseFloat(receipt.change || '0').toFixed(2)}`, 140, yPosition, { align: 'right' });
    
    // Security
    yPosition += 10;
    doc.text(`RefNo: ${receipt.receiptsNumber || receipt._id.slice(-8)}`, 14, yPosition);
    yPosition += 7;
    doc.text(`Seller: ${sellerName}`, 14, yPosition);
    
    // Footer
    yPosition += 15;
    doc.setFontSize(8);
    doc.text('Powered by Aselar, a TeX product.', 105, yPosition, { align: 'center' });
    yPosition += 5;
    doc.text('Thank you for your business!', 105, yPosition + 5, { align: 'center' });
    
    // Save PDF
    const fileName = `Receipt_${receipt._id.slice(-8)}_${new Date().toISOString().slice(0, 10)}.pdf`;
    doc.save(fileName);
  };

  const handlePrint = (index: number) => {
    const receipt = pageReceipts[index]; // CHANGED: index is within the current page
    if (!receipt || !profileData || !businessData) {
      toast.error('Missing receipt or business data');
      return;
    }
    
    exportReceiptToPDF(receipt, profileData, businessData, sellerFor(receipt));
    toast.success('PDF downloaded!');
  };

  const openDeleteModal = (receiptId: string, receiptName: string) => {
    setDeleteModal({
      isOpen: true,
      receiptId,
      receiptName
    });
  };

  const closeDeleteModal = () => {
    setDeleteModal({
      isOpen: false,
      receiptId: '',
      receiptName: ''
    });
  };

  const handleDelete = async () => {
    const { receiptId } = deleteModal;
    setDeletingId(receiptId);
    
    try {
      await axios.delete(`${import.meta.env.VITE_RECEIPT_BACKEND_SERVICE_URL}api/receipts/${receiptId}`, {
        withCredentials: true,
        headers: { "Authorization": `Bearer ${localStorage.getItem('token')}` }
      });
      toast.success('Receipt deleted successfully!');
      fetchReceipts();
      closeDeleteModal();
    } catch (error: any) {
      console.error(error);
      toast.error(`Failed to delete receipt: ${error.response?.data?.message || error.message}`);
    } finally {
      setDeletingId(null);
    }
  };

  const handlePageChange = (newPage: number) => {
    if (newPage >= 1 && newPage <= totalPages) {
      setCurrentPage(newPage);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  const formatDate = (dateString?: string) => {
    if (!dateString) return 'N/A';
    return new Date(dateString).toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric'
    });
  };

  const formatFileSize = (receipt: ReceiptData) => {
    const itemCount = receipt.inputs?.length || 0;
    const baseSize = 2.5;
    const itemSize = itemCount * 0.3;
    return `${(baseSize + itemSize).toFixed(1)} KB`;
  };

  if (loading) {
    return (
      <div className={styles.loadingContainer}>
        <ClipLoader size={50} color="#0f3460" />
        <p>Loading your receipts...</p>
      </div>
    );
  }

  return (
    <div className={styles.cover}>
      <div className={styles.topTitles}>
        <div className={styles.headerLeft}>
          <h2 className={styles.pageTitle}>Receipt Manager</h2>
          <div className={styles.statsCards}>
            <div className={styles.statCard}>
              <span className={styles.statNumber}>{filteredReceipts.length}</span>
              <span className={styles.statLabel}>{filtersActive ? 'Matching Receipts' : 'Total Receipts'}</span>
            </div>
            <div className={styles.statCard}>
              <span className={styles.statNumber}>{currentPage}</span>
              <span className={styles.statLabel}>Current Page</span>
            </div>
          </div>
        </div>
        
        <div className={styles.headerActions}>
          <Link to="/quick-receipt">
            <button className={styles.buttonReceipt}>New Receipt</button>
          </Link>
          <Link to="/receipt-template">
            <button className={styles.buttonRecent}>Recent Receipt</button>
          </Link>
          <button className={styles.buttonTotals} onClick={handleShowSummary}>
            <FontAwesomeIcon icon={faCalculator} />
            <span>Sales Summary</span>
          </button>
        </div>
      </div>

      {/* NEW: filters */}
      {allReceipts.length > 0 && (
        <div className={styles.filterBar}>
          <label className={`${styles.filterField} ${styles.filterSearch}`}>
            Receipt number
            <input
              type="text"
              className={styles.filterInput}
              placeholder="e.g. RC-1A2B3C4D"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              autoComplete="off"
            />
          </label>
          <label className={styles.filterField}>
            From
            <input
              type="date"
              className={styles.filterInput}
              value={dateFrom}
              max={dateTo || undefined}
              onChange={(e) => setDateFrom(e.target.value)}
            />
          </label>
          <label className={styles.filterField}>
            To
            <input
              type="date"
              className={styles.filterInput}
              value={dateTo}
              min={dateFrom || undefined}
              onChange={(e) => setDateTo(e.target.value)}
            />
          </label>
          {filtersActive && (
            <button type="button" className={styles.filterClear} onClick={clearFilters}>
              Clear
            </button>
          )}
        </div>
      )}

      {allReceipts.length === 0 ? (
        <div className={styles.noDataContainer}>
          <div className={styles.noDataIcon}>📄</div>
          <h3>No receipts found</h3>
          <p>You haven't created any receipts yet.</p>
          <Link to="/quick-receipt">
            <button className={styles.createButton}>Create Your First Receipt</button>
          </Link>
        </div>
      ) : filteredReceipts.length === 0 ? (
        <div className={styles.noDataContainer}>
          <div className={styles.noDataIcon}>🔍</div>
          <h3>No receipts match your filters</h3>
          <p>Try a different receipt number or date range.</p>
          <button className={styles.createButton} onClick={clearFilters}>Clear filters</button>
        </div>
      ) : (
        <>
          <div className={styles.receiptsGrid}>
            {pageReceipts.map((receipt, index) => (
              <div key={receipt._id} className={styles.receiptCard}>
                <div className={styles.cardPreview}>
                  <div 
                    ref={el => receiptRefs.current[index] = el}
                    className={styles.wrapper}
                  >
                    <div className={styles.addressPlusLogo}>
                      <img src={profileData?.profilePicture || '/default-logo.png'} alt={`${profileData?.nameOfBusiness || 'Company'} logo`} className={styles.logo} />
                      <div className={styles.text}>
                        <h4>{profileData?.nameOfBusiness || 'TeX-Technology Extreme'}</h4>
                        <h4>{businessData?.place || 'Plot 1234'}</h4>
                        <h4>{businessData?.businessDescription || 'Box 3456, Phakalane'}</h4>
                        <h4>{profileData?.emailBusiness || 'tex@robotics.bw'}</h4>
                        <h4>{businessData?.businessNature || 'Fair Grounds'}</h4>
                      </div>
                    </div>

                    <div className={styles.receiptHeader}>
                      <h3>SALES RECEIPT</h3>
                      {receipt.date && (
                        <h4>Date: {formatDate(receipt.date)}</h4>
                      )}
                      <h4>Receipt ID: {receipt._id.slice(-6)}</h4>
                    </div>
            
                    <div className={styles.items}>
                      <h4>Product</h4>
                      <h4>Qty</h4>
                  
                      <h4>Unit</h4>
                      <h4>Price(P)</h4>
                    </div>
            
                    {receipt.inputs && receipt.inputs.length > 0 ? (
                      <div className={styles.itemsContainer}>
                        {receipt.inputs.map((item, itemIndex) => (
                          <div key={item._id || `item-${itemIndex}`} className={styles.contentsOfReceipts}>
                            <div className={styles.productName}>{item.field3}</div>
                            <div className={styles.quantity}>{item.field1}</div>
                            <div className={styles.unit}>{item.field2}</div>
                            <div className={styles.price}>{item.field4 === 'na' ? '-' : item.field4}</div>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <p className={styles.noProducts}>No products found.</p>
                    )}
            
                    <div className={styles.divider}></div>
                    
                    <div className={styles.adding}>
                      <div className={styles.total}>
                        <h4 className={styles.totalHeader}>Total-P</h4>
                        <div className={styles.totalAmount}>BWP {receipt.grandTotal || '0'}</div>
                      </div>
            
                      <div className={styles.cashPaid}>
                        <h4>Paid-P</h4>
                        <div className={styles.paidAmount}>BWP {receipt.cash || '0'}</div>
                      </div>
            
                      <div className={styles.balance}>
                        <h4>Balance-P</h4>
                        <div className={styles.balanceAmount}>BWP {receipt.change || '0'}</div>
                      </div>
                    </div>
            
                    <div className={styles.security}>
                      <h4>RefNo.{receipt.receiptsNumber || receipt._id.slice(-8)}</h4>
                      <h4>Seller: {sellerFor(receipt)}</h4>
                    </div>
                    
                    <div className={styles.footer}>
                      <p className={styles.tag}>Powered by Aselar, a TeX product.</p>
                      <p className={styles.thankYou}>Thank you for your business!</p>
                    </div>
                  </div>
                </div>

                <div className={styles.cardInfo}>
                  <h4 className={styles.cardTitle}>Receipt {receipt.receiptsNumber || receipt._id.slice(-8)}</h4>
                  <div className={styles.cardMeta}>
                    <span className={styles.cardSize}>{formatFileSize(receipt)}</span>
                    <span className={styles.cardDate}>{formatDate(receipt.createdAt || receipt.date)}</span>
                  </div>
                </div>
                
                <div className={styles.cardActions}>
                  <button 
                    className={`${styles.actionButton} ${styles.downloadButton}`}
                    onClick={() => handlePrint(index)}
                    title="Download PDF"
                  >
                    <FontAwesomeIcon icon={faDownload} />
                  </button>
                  
                  <button
                    className={`${styles.actionButton} ${styles.deleteButton}`}
                    onClick={() => openDeleteModal(receipt._id, `Receipt ${receipt._id.slice(-8)}`)}
                    disabled={!!deletingId}
                    title="Delete Receipt"
                  >
                    {deletingId === receipt._id ? (
                      <ClipLoader size={16} color="#fff" />
                    ) : (
                      <FontAwesomeIcon icon={faTrash} />
                    )}
                  </button>
                </div>
              </div>
            ))}
          </div>

          {totalPages > 1 && (
            <div className={styles.pagination}>
              <button
                className={`${styles.paginationButton} ${currentPage === 1 ? styles.disabled : ''}`}
                onClick={() => handlePageChange(currentPage - 1)}
                disabled={currentPage === 1}
              >
                Previous
              </button>
              
              <div className={styles.pageInfo}>
                <span className={styles.pageNumbers}>
                  {Array.from({ length: Math.min(5, totalPages) }, (_, i) => {
                    const pageNum = Math.max(1, Math.min(totalPages - 4, currentPage - 2)) + i;
                    return (
                      <button
                        key={pageNum}
                        className={`${styles.pageNumber} ${currentPage === pageNum ? styles.active : ''}`}
                        onClick={() => handlePageChange(pageNum)}
                      >
                        {pageNum}
                      </button>
                    );
                  })}
                </span>
                <span className={styles.pageText}>
                  of {totalPages} pages
                </span>
              </div>

              <button
                className={`${styles.paginationButton} ${currentPage === totalPages ? styles.disabled : ''}`}
                onClick={() => handlePageChange(currentPage + 1)}
                disabled={currentPage === totalPages}
              >
                Next
              </button>
            </div>
          )}
        </>
      )}

      <DeleteConfirmationModal
        isOpen={deleteModal.isOpen}
        receiptId={deleteModal.receiptId}
        onConfirm={handleDelete}
        onCancel={closeDeleteModal}
        isDeleting={!!deletingId}
      />

      <SummaryModal
        isOpen={summaryOpen}
        onClose={() => setSummaryOpen(false)}
        receiptCount={filteredReceipts.length}
        totalSales={summary.totalSales}
        totalReceived={summary.totalReceived}
        bySeller={summary.bySeller}
        byMethod={summary.byMethod}
        items={summary.items}
        pendingSellers={summary.pendingSellers}
        filtersActive={filtersActive}
      />
    </div>
  );
};

export default AllReceipts;