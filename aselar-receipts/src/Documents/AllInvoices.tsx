import React, { useState, useEffect, useMemo } from 'react';
import { Link } from 'react-router-dom';
import axios from 'axios';
import { toast } from 'react-toastify';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import {
  faTrash,
  faTimes,
  faExclamationTriangle,
  faEye,
  faFileCsv
} from '@fortawesome/free-solid-svg-icons';
import { ClipLoader } from 'react-spinners';
import styles from './AllInvoices.module.css';

type Tab = 'all' | 'output' | 'input';

interface InvoiceItem {
  field1: string;
  field2: string;
  field3: number;
  field4: number;
  taxCategory?: 'standard' | 'zero' | 'exempt';
  _id?: string;
}

interface InvoiceData {
  _id: string;
  invoiceNumber?: string;
  direction?: 'output' | 'input';
  fields?: InvoiceItem[];
  totalSum: string;
  addition: string;
  vat: string;
  date?: string;
  createdAt?: string;
  dueDate?: string;
  status?: string;
  customerName?: string;
  counterpartyName?: string;
  counterpartyTin?: string;
  supplierInvoiceNumber?: string;
  currency?: string;
  exchangeRate?: number;
  purchaseType?: 'local' | 'imported';
  reverseCharge?: boolean;
  reverseChargeVat?: number;
  standardRatedAmount?: number;
  zeroRatedAmount?: number;
  exemptAmount?: number;
}

interface DeleteModalProps {
  isOpen: boolean;
  invoiceId: string;
  onConfirm: () => void;
  onCancel: () => void;
  isDeleting: boolean;
}

// ───────────── helpers ─────────────
const toNum = (v: unknown): number => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  const n = parseFloat(String(v ?? '').replace(/[^0-9.-]+/g, ''));
  return Number.isFinite(n) ? n : 0;
};

// Plain address of the invoice service (set VITE_INVOICE_SERVICE_URL in production). Trailing slashes are
// removed here; every request below adds "/api/..." itself, so do not put "/api" in the variable.
const INVOICE_URL = String(import.meta.env.VITE_INVOICE_SERVICE_URL || 'http://localhost:5004').replace(/\/+$/, '');

// The login cookie does not travel between different addresses in production, so the saved token is also sent as a header
const authHeaders = (): Record<string, string> => {
  const token = localStorage.getItem('token');
  return token ? { Authorization: `Bearer ${token}` } : {};
};

const money = (n: number) =>
  n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Dates are stored as UTC midnight (from the date picker), so format in UTC
const formatDate = (d?: string) => {
  if (!d) return 'N/A';
  const dt = new Date(d);
  if (isNaN(dt.getTime())) return 'N/A';
  return dt.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
};

const isoDay = (d?: string) => {
  if (!d) return '';
  const dt = new Date(d);
  return isNaN(dt.getTime()) ? '' : dt.toISOString().slice(0, 10);
};

const ymd = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const isInputInvoice = (inv: InvoiceData) => inv.direction === 'input';
const invoiceDay = (inv: InvoiceData) => isoDay(inv.date || inv.createdAt);
const partyName = (inv: InvoiceData) => inv.counterpartyName || inv.customerName || '';

// CSV helpers (text cells are protected from being run as formulas in Excel)
const csvText = (v: string): string => {
  let s = v ?? '';
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csvNum = (n: number): string => n.toFixed(2);
// all-digit TINs would lose leading zeros in Excel, so force them to text
const csvTin = (tin: string): string => (/^\d+$/.test(tin) ? `"=""${tin}"""` : csvText(tin));

const DeleteConfirmationModal: React.FC<DeleteModalProps> = ({
  isOpen,
  invoiceId,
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
          <p>Are you sure you want to delete this record?</p>
          <p className={styles.invoiceId}>Record ID: {invoiceId.slice(-8)}</p>
          <p className={styles.warningText}>This action cannot be undone. Tax records usually have to be kept for several years.</p>
        </div>
        <div className={styles.modalFooter}>
          <button className={styles.cancelButton} onClick={onCancel} disabled={isDeleting}>
            Cancel
          </button>
          <button className={styles.modalDeleteButton} onClick={onConfirm} disabled={isDeleting}>
            {isDeleting ? (
              <>
                <ClipLoader size={16} color="#fff" />
                <span>Deleting...</span>
              </>
            ) : (
              <>
                <FontAwesomeIcon icon={faTrash} />
                <span>Delete</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};

const AllInvoices: React.FC = () => {
  const [invoices, setInvoices] = useState<InvoiceData[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const [tab, setTab] = useState<Tab>('all');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [search, setSearch] = useState('');

  const [deleteModal, setDeleteModal] = useState<{
    isOpen: boolean;
    invoiceId: string;
  }>({
    isOpen: false,
    invoiceId: ''
  });

  useEffect(() => {
    fetchInvoices();
  }, []);

  const fetchInvoices = async () => {
    try {
      setLoading(true);
      const response = await axios.get(`${INVOICE_URL}/api/get-invoices`, {
        withCredentials: true,
        headers: authHeaders(),
      });
      const list = response.data?.invoices || response.data;
      setInvoices(Array.isArray(list) ? list : []);
    } catch (error: any) {
      console.error('Fetch invoices error:', error);
      // 404 means no invoices yet, which is an empty state and not an error
      if (error.response?.status === 404) {
        setInvoices([]);
      } else {
        toast.error('Failed to fetch invoices');
      }
    } finally {
      setLoading(false);
    }
  };

  // ───────────── filtering ─────────────
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return invoices
      .filter((inv) => {
        const input = isInputInvoice(inv);
        if (tab === 'input' && !input) return false;
        if (tab === 'output' && input) return false;

        const day = invoiceDay(inv);
        if (from && (!day || day < from)) return false;
        if (to && (!day || day > to)) return false;

        if (q) {
          const haystack = [
            inv.invoiceNumber,
            inv.supplierInvoiceNumber,
            partyName(inv),
            inv.counterpartyTin
          ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
          if (!haystack.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => (invoiceDay(b) > invoiceDay(a) ? 1 : invoiceDay(b) < invoiceDay(a) ? -1 : 0));
  }, [invoices, tab, from, to, search]);

  const summary = useMemo(() => {
    const s = { outCount: 0, inCount: 0, outVat: 0, inVat: 0, reverseVat: 0 };
    filtered.forEach((inv) => {
      if (isInputInvoice(inv)) {
        s.inCount += 1;
        s.inVat += toNum(inv.vat);
        s.reverseVat += toNum(inv.reverseChargeVat);
      } else {
        s.outCount += 1;
        s.outVat += toNum(inv.vat);
      }
    });
    return s;
  }, [filtered]);

  const setMonth = (offset: number) => {
    const now = new Date();
    const start = new Date(now.getFullYear(), now.getMonth() + offset, 1);
    const end = new Date(now.getFullYear(), now.getMonth() + offset + 1, 0);
    setFrom(ymd(start));
    setTo(ymd(end));
  };

  const clearFilters = () => {
    setFrom('');
    setTo('');
    setSearch('');
    setTab('all');
  };

  const filtersActive = !!(from || to || search || tab !== 'all');

  // ───────────── CSV export of the filtered list ─────────────
  const handleExportCsv = () => {
    if (filtered.length === 0) {
      toast.error('Nothing to export for these filters');
      return;
    }

    const headers = [
      'Direction', 'Invoice No', 'Supplier Invoice No', 'Invoice Date', 'Counterparty TIN', 'Counterparty Name',
      'Currency', 'Standard-rated (BWP)', 'Zero-rated (BWP)', 'Exempt (BWP)', 'Net (BWP)', 'VAT (BWP)',
      'Reverse-charge VAT (BWP)', 'Total (BWP)', 'Purchase Type', 'Status'
    ];

    const rows = filtered.map((inv) => {
      const input = isInputInvoice(inv);
      return [
        csvText(input ? 'Input' : 'Output'),
        csvText(inv.invoiceNumber || ''),
        csvText(inv.supplierInvoiceNumber || ''),
        csvText(invoiceDay(inv)),
        csvTin(inv.counterpartyTin || ''),
        csvText(partyName(inv)),
        csvText((inv.currency || 'BWP').toUpperCase()),
        csvNum(toNum(inv.standardRatedAmount)),
        csvNum(toNum(inv.zeroRatedAmount)),
        csvNum(toNum(inv.exemptAmount)),
        csvNum(toNum(inv.addition)),
        csvNum(toNum(inv.vat)),
        csvNum(toNum(inv.reverseChargeVat)),
        csvNum(toNum(inv.totalSum)),
        csvText(input ? inv.purchaseType || 'local' : ''),
        csvText(inv.status || '')
      ].join(',');
    });

    const csv = [headers.join(','), ...rows].join('\r\n');
    const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `invoices-${from || 'all'}-to-${to || 'all'}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  // ───────────── delete ─────────────
  const openDeleteModal = (invoiceId: string) => {
    setDeleteModal({ isOpen: true, invoiceId });
  };

  const closeDeleteModal = () => {
    setDeleteModal({ isOpen: false, invoiceId: '' });
  };

  const handleDelete = async () => {
    const { invoiceId } = deleteModal;
    setDeletingId(invoiceId);

    try {
      await axios.delete(`${INVOICE_URL}/api/invoices/${invoiceId}`, {
        withCredentials: true,
        headers: authHeaders(),
      });
      toast.success('Deleted successfully!');
      fetchInvoices();
      closeDeleteModal();
    } catch (error: any) {
      console.error(error);
      toast.error(`Failed to delete: ${error.response?.data?.message || error.message}`);
    } finally {
      setDeletingId(null);
    }
  };

  if (loading) {
    return (
      <div className={styles.loadingContainer}>
        <ClipLoader size={50} color="#6366f1" />
        <p>Loading your invoices...</p>
      </div>
    );
  }

  return (
    <div className={styles.cover}>
      <div className={styles.topTitles}>
        <div className={styles.headerLeft}>
          <h2 className={styles.pageTitle}>Invoices &amp; Purchases</h2>
          <div className={styles.statsCards}>
            <div className={styles.statCard}>
              <span className={styles.statNumber}>{summary.outCount}</span>
              <span className={styles.statLabel}>Sales invoices</span>
              <span className={styles.statSub}>VAT P{money(summary.outVat)}</span>
            </div>
            <div className={styles.statCard}>
              <span className={styles.statNumber}>{summary.inCount}</span>
              <span className={styles.statLabel}>Purchase records</span>
              <span className={styles.statSub}>VAT P{money(summary.inVat)}</span>
            </div>
            {summary.reverseVat > 0 && (
              <div className={styles.statCard}>
                <span className={styles.statNumber}>P{money(summary.reverseVat)}</span>
                <span className={styles.statLabel}>Reverse-charge VAT</span>
              </div>
            )}
          </div>
        </div>

        <div className={styles.headerActions}>
          <Link to="/invoice">
            <button className={styles.buttonInvoice}>New Invoice</button>
          </Link>
          <Link to="/invoice-template">
            <button className={styles.buttonRecent}>Recent Invoice</button>
          </Link>
        </div>
      </div>

      {invoices.length === 0 ? (
        <div className={styles.noDataContainer}>
          <div className={styles.noDataIcon}>📄</div>
          <h3>No invoices found</h3>
          <p>You haven't created any invoices or purchase records yet.</p>
          <Link to="/invoice">
            <button className={styles.createButton}>Create Your First Invoice</button>
          </Link>
        </div>
      ) : (
        <>
          <div className={styles.filterBar}>
            <div className={styles.tabs}>
              <button
                className={`${styles.tab} ${tab === 'all' ? styles.tabActive : ''}`}
                onClick={() => setTab('all')}
              >All</button>
              <button
                className={`${styles.tab} ${tab === 'output' ? styles.tabActive : ''}`}
                onClick={() => setTab('output')}
              >Sales (Output)</button>
              <button
                className={`${styles.tab} ${tab === 'input' ? styles.tabActive : ''}`}
                onClick={() => setTab('input')}
              >Purchases (Input)</button>
            </div>

            <div className={styles.filterFields}>
              <label className={styles.filterField}>
                <span>From</span>
                <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
              </label>
              <label className={styles.filterField}>
                <span>To</span>
                <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
              </label>
              <label className={`${styles.filterField} ${styles.searchField}`}>
                <span>Search</span>
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="number, name or TIN"
                />
              </label>
            </div>

            <div className={styles.filterButtons}>
              <button className={styles.chip} onClick={() => setMonth(0)}>This month</button>
              <button className={styles.chip} onClick={() => setMonth(-1)}>Last month</button>
              {filtersActive && (
                <button className={styles.chip} onClick={clearFilters}>Clear</button>
              )}
              <button className={styles.exportButton} onClick={handleExportCsv}>
                <FontAwesomeIcon icon={faFileCsv} />
                <span>Export CSV</span>
              </button>
            </div>
          </div>

          {filtered.length === 0 ? (
            <div className={styles.noMatch}>No records match these filters.</div>
          ) : (
            <div className={styles.list}>
              <div className={`${styles.row} ${styles.rowHead}`}>
                <span>Type</span>
                <span>Number</span>
                <span>Counterparty</span>
                <span>Date</span>
                <span className={styles.num}>Net (BWP)</span>
                <span className={styles.num}>VAT (BWP)</span>
                <span className={styles.num}>Total (BWP)</span>
                <span>Status</span>
                <span></span>
              </div>

              {filtered.map((inv) => {
                const input = isInputInvoice(inv);
                const name = partyName(inv);
                return (
                  <div key={inv._id} className={styles.row}>
                    <span data-label="Type">
                      <span className={`${styles.badge} ${input ? styles.badgeInput : styles.badgeOutput}`}>
                        {input ? 'Purchase' : 'Sale'}
                      </span>
                    </span>

                    <span data-label="Number" className={styles.cellMain}>
                      <strong>{inv.invoiceNumber || inv._id.slice(-6)}</strong>
                      {input && inv.supplierInvoiceNumber && (
                        <small>Supplier: {inv.supplierInvoiceNumber}</small>
                      )}
                    </span>

                    <span data-label="Counterparty" className={styles.cellMain}>
                      <strong>{name || '—'}</strong>
                      <small>{inv.counterpartyTin ? `TIN ${inv.counterpartyTin}` : 'No TIN'}</small>
                    </span>

                    <span data-label="Date">{formatDate(inv.date || inv.createdAt)}</span>

                    <span data-label="Net" className={styles.num}>
                      {money(toNum(inv.addition))}
                      {inv.currency && inv.currency !== 'BWP' && <small>{inv.currency}</small>}
                    </span>

                    <span data-label="VAT" className={styles.num}>
                      {money(toNum(inv.vat))}
                      {inv.reverseCharge && <small>RC {money(toNum(inv.reverseChargeVat))}</small>}
                    </span>

                    <span data-label="Total" className={`${styles.num} ${styles.totalCell}`}>
                      {money(toNum(inv.totalSum))}
                    </span>

                    <span data-label="Status">
                      {inv.status ? (
                        <span className={`${styles.status} ${styles['status_' + inv.status] || ''}`}>
                          {inv.status}
                        </span>
                      ) : '—'}
                    </span>

                    <span className={styles.rowActions}>
                      <Link
                        to={`/invoice-template?id=${inv._id}`}
                        className={`${styles.actionButton} ${styles.viewButton}`}
                        title="Open"
                      >
                        <FontAwesomeIcon icon={faEye} />
                      </Link>
                      <button
                        className={`${styles.actionButton} ${styles.rowDelete}`}
                        onClick={() => openDeleteModal(inv._id)}
                        disabled={!!deletingId}
                        title="Delete"
                      >
                        {deletingId === inv._id ? (
                          <ClipLoader size={16} color="#fff" />
                        ) : (
                          <FontAwesomeIcon icon={faTrash} />
                        )}
                      </button>
                    </span>
                  </div>
                );
              })}
            </div>
          )}

          <p className={styles.listFoot}>
            Showing {filtered.length} of {invoices.length} records
          </p>
        </>
      )}

      <DeleteConfirmationModal
        isOpen={deleteModal.isOpen}
        invoiceId={deleteModal.invoiceId}
        onConfirm={handleDelete}
        onCancel={closeDeleteModal}
        isDeleting={!!deletingId}
      />
    </div>
  );
};

export default AllInvoices;