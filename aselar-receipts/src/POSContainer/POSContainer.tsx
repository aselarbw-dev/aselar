import React, { useState, useEffect, useCallback, useRef } from 'react';
import CategoryLists from '../CategoryLists/CategoryLists';
import ItemsList from '../ItemsList/ItemsList';
import NumberPad from '../NumberPad/NumberPad';
import Receipt from '../Receipt/Receipt';
import styles from './POSContainer.module.css';
import {useNavigate,Link} from 'react-router-dom';
import { setSaleInProgress } from '../Hooks/useAutoLogout';
import { toast } from 'react-toastify';
import BarcodeScanner from '../Scans/BarcodeScanner'; // Import the BarcodeScanner component
// Define types
interface Item {
  _id: string;
  name: string;
  sellingPrice: number;
  categoryId?: string; // Made optional to match ItemsList's expected type
}

interface ReceiptItem {
  id: string; // Added for item identification
  name: string;
  quantity: number;
  price: number;
  discount: number; // Optional item discount
  discountBy?: string; // NEW: seller who gave this item's discount
  categoryId: string; // NEW: For processSale
  itemId: string; // NEW: Item _id for targeted deduction
}

// NEW: one row returned by GET /bulk/search
interface SearchResult {
  _id: string;
  name: string;
  sellingPrice: number;
  quantity: number;
  unit: string;
  barcode: string;
  customCode: string;
  categoryId: string;
  categoryName: string;
  matchType: 'code' | 'category_code' | 'text';
}

// NEW: who a lay-buy is for. Used only to find the lay-buy later; never displayed.
interface LaybuyCustomer {
  name: string;
  idNumber: string;
  phone: string;
}

// NEW: one payment as sent to the backend. "amount" is what was applied to the sale,
// so the amounts on one receipt add up to the total.
interface PaymentLine {
  method: string;
  amount: number;
}

// NEW: one payment collected in the split-payment popup.
// applied = what counts towards the total, tendered = what the customer handed over
// (they differ only for cash that gives change).
interface SplitLine {
  method: string;
  applied: number;
  tendered: number;
}

// Constants
const VAT_RATE = 0.14; // 14% VAT in Botswana

// NEW: ways a lay-buy deposit (or the balance of a split payment) can be paid.
// Same list as the payment modal, minus Lay-buy. Pay2Cell and Ewallet added.
const DEPOSIT_METHODS = ['Cash', 'Swiped', 'Orange Money', 'MyZaka', 'Pay2Cell', 'Ewallet', 'Other'] as const;

// NEW: a sale can be split across at most this many payments (the server enforces it too)
const MAX_PAYMENT_LINES = 5;

// NEW: minimum lay-buy deposit, as a percentage of the receipt total. Edit freely (lowest should stay 30).
const LAYBUY_PERCENTS = [30, 40, 50, 60];
// NEW: 0 means "no minimum"
const LAYBUY_STARTING_PERCENT = 30;
// NEW: key used to remember the default minimum-deposit percentage on this device
const LAYBUY_PERCENT_KEY = 'laybuyMinDepositPercent';

// NEW: read the saved default percentage (0 = no minimum); falls back to 30
const readDefaultPercent = (): number => {
  try {
    const raw = localStorage.getItem(LAYBUY_PERCENT_KEY);
    if (raw === null) return LAYBUY_STARTING_PERCENT;
    const n = Number(raw);
    return n === 0 || LAYBUY_PERCENTS.includes(n) ? n : LAYBUY_STARTING_PERCENT;
  } catch {
    return LAYBUY_STARTING_PERCENT;
  }
};

// NEW: money is compared in cents so floating-point noise never blocks a correct payment
const toCents = (n: number) => Math.round(n * 100);
const fromCents = (c: number) => c / 100;

// NEW: one reference per sale, shared by the stock deduction (stock history) and the receipt
const newSaleRef = () =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

// Custom hook for receipt management
const useReceiptManager = (vatEnabled: boolean = true) => {
  const [receiptItems, setReceiptItems] = useState<ReceiptItem[]>([]);
  const [subtotal, setSubtotal] = useState<number>(0);
  const [discountAmount, setDiscountAmount] = useState<number>(0);
  const [cashPaid, setCashPaid] = useState<number>(0);
  const [globalDiscountBy, setGlobalDiscountBy] = useState<string>(''); // NEW: seller who gave the global discount


  // Calculate derived values
   // Calculate derived values
  const vat = vatEnabled ? (subtotal - discountAmount) * VAT_RATE : 0; // CHANGED
  const total = subtotal - discountAmount + vat;
  const change = cashPaid - total;

  // NEW: unique list of sellers who gave a discount on this receipt
  const discountedBy: string[] = Array.from(
    new Set([
      ...receiptItems
        .filter(i => i.discount > 0 && i.discountBy)
        .map(i => i.discountBy as string),
      ...(globalDiscountBy ? [globalDiscountBy] : []),
    ])
  );

  // Add item to receipt
  const addItem = useCallback((item: Item, quantity: number) => {
    const newItem: ReceiptItem = {
      id: `${item._id}-${Date.now()}`, // Create unique ID for the receipt item
      name: item.name,
      discount: 0, 
      quantity,
      price: item.sellingPrice,
      categoryId: item.categoryId || '', // Ensure it's set (from fetch or fallback)
      itemId: item._id, // NEW: Capture for targeted update
    };
    
    setReceiptItems(prev => [...prev, newItem]);
    setSubtotal(prev => prev + (quantity * item.sellingPrice));
  }, []);

  // Remove item from receipt
  const removeItem = useCallback((itemId: string) => {
    setReceiptItems(prev => {
      const itemToRemove = prev.find(item => item.id === itemId);
      
      if (itemToRemove) {
        // Update subtotal
        const itemTotal = itemToRemove.quantity * itemToRemove.price;
        setSubtotal(current => current - itemTotal);
        
        // Update discount if this item had one
        if (itemToRemove.discount && itemToRemove.discount > 0) {
          setDiscountAmount(current => current - itemToRemove.discount);
        }
      }
      
      return prev.filter(item => item.id !== itemId);
    });
  }, []);

  // Apply discount to specific item (records who gave it)
  const applyItemDiscount = useCallback((itemId: string, discount: number, discountBy: string) => {
    setReceiptItems(prev => prev.map(item => {
      if (item.id === itemId) {
        // If item already had a discount, remove it from total first
        if (item.discount && item.discount > 0) {
          setDiscountAmount(current => current - item.discount + discount);
        } else {
          setDiscountAmount(current => current + discount);
        }
        
        // Return updated item
        return { ...item, discount, discountBy: discount > 0 ? discountBy : '' };
      }
      return item;
    }));
  }, []);

  // Apply global discount percentage (records who gave it)
  const applyGlobalDiscount = useCallback((percentage: number, discountBy: string) => {
    const newDiscountAmount = (subtotal * percentage) / 100;
    setDiscountAmount(newDiscountAmount);
    setGlobalDiscountBy(percentage > 0 ? discountBy : '');
  }, [subtotal]);

  // Update cash paid
  const updateCashPaid = useCallback((amount: number) => {
    setCashPaid(amount);
  }, []);

  // Clear receipt
  const clearReceipt = useCallback(() => {
    setReceiptItems([]);
    setSubtotal(0);
    setDiscountAmount(0);
    setCashPaid(0);
    setGlobalDiscountBy('');
  }, []);

  return {
    receiptItems,
    subtotal,
    vat,
    discountAmount,
    discountedBy,
    total,
    cashPaid,
    change,
    addItem,
    removeItem,
    applyItemDiscount,
    applyGlobalDiscount,
    updateCashPaid,
    clearReceipt
  };
};
import { useSellerContext } from '../Sellers/SellerNameProvider'


import { useAuth } from '../context/AuthContext';
import PaymentMethodModal from '../Payment/PaymentMethodModal'; // Import the PaymentMethodModal component
const POSContainer: React.FC = () => {
  // NEW: VAT toggle for clients not VAT-registered (remembered on this device)
const [vatEnabled, setVatEnabled] = useState<boolean>(
  () => localStorage.getItem('vatEnabled') !== 'false'
);
const handleVatToggle = (checked: boolean) => {
  setVatEnabled(checked);
  localStorage.setItem('vatEnabled', String(checked));
};
  const { user } = useAuth();
const scanOnlyMode = user?.scanOnlyMode ?? false;
  const [selectedCategoryId, setSelectedCategoryId] = useState<string | null>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [showNumberPad, setShowNumberPad] = useState<boolean>(false);
  const [selectedItem, setSelectedItem] = useState<Item | null>(null);
  const [loadingItems, setLoadingItems] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const navigate=useNavigate()
   const [showScanner, setShowScanner] = useState<boolean>(false);
const [scanLookupLoading, setScanLookupLoading] = useState<boolean>(false)
  // New state variables for added features
  const [showDiscountPad, setShowDiscountPad] = useState<boolean>(false);
  const [discountItemId, setDiscountItemId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [status, setStatus] = useState<string | null>(null);
  const [showPaymentModal, setShowPaymentModal] = useState<boolean>(false);
const [paymentMethod, setPaymentMethod] = useState<string>('');
// NEW: lay-buy sale type + due date, driven by the payment modal
const [saleType, setSaleType] = useState<'full' | 'laybuy'>('full');
const [laybuyDueDate, setLaybuyDueDate] = useState<string | null>(null);
// NEW: who the lay-buy is for (search only, never displayed). Kept in memory until submit.
const [laybuyCustomer, setLaybuyCustomer] = useState<LaybuyCustomer | null>(null);
// NEW: how the lay-buy deposit was paid, picked in its own popup
const [depositMethod, setDepositMethod] = useState<string>('');
const [showDepositModal, setShowDepositModal] = useState<boolean>(false);
// NEW: minimum lay-buy deposit (% of the total). The default is remembered on this device; 0 = no minimum.
const [laybuyDefaultPercent, setLaybuyDefaultPercent] = useState<number>(() => readDefaultPercent());
const [laybuyPercent, setLaybuyPercent] = useState<number>(() => readDefaultPercent());
// NEW: split payment popup — shown when the amount paid is less than the total
const [showSplitModal, setShowSplitModal] = useState<boolean>(false);
const [splitLines, setSplitLines] = useState<SplitLine[]>([]); // payments collected so far (the first is the one typed on the receipt)
const [splitMethod, setSplitMethod] = useState<string | null>(null); // method picked for the next payment
const [splitAmountText, setSplitAmountText] = useState<string>('');
const [splitError, setSplitError] = useState<string | null>(null);
 const stockDeductedForRef = useRef<string>('');
 // NEW: the reference shared by this sale's stock deduction and its receipt (kept across retries)
 const saleRefRef = useRef<string>('');
// NEW: search / filter state (name, category, barcode or custom code)
const [searchTerm, setSearchTerm] = useState<string>('');
const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
const [searchLoading, setSearchLoading] = useState<boolean>(false);
const { sellerName } = useSellerContext();
  
  // Use our receipt manager hook
  const {
    receiptItems,
    subtotal,
    vat,
    discountAmount,
    discountedBy,
    total,
    cashPaid,
    change,
    addItem,
    removeItem,
    applyItemDiscount,
    applyGlobalDiscount,
    updateCashPaid,
    clearReceipt
  } = useReceiptManager(vatEnabled);

  // NEW: the smallest deposit allowed for this lay-buy, in cents (rounded UP so the percentage is never undershot)
  const laybuyMinDepositCents =
    saleType === 'laybuy' && laybuyPercent > 0 && total > 0
      ? Math.ceil((toCents(total) * laybuyPercent) / 100 - 1e-9)
      : 0;

  // NEW: remember the chosen percentage as this device's default
  const handleMakePercentDefault = () => {
    try {
      localStorage.setItem(LAYBUY_PERCENT_KEY, String(laybuyPercent));
    } catch {
      // storage unavailable: the pick still works for this lay-buy
    }
    setLaybuyDefaultPercent(laybuyPercent);
    toast.info(
      laybuyPercent === 0
        ? 'Default set: no minimum deposit'
        : `Default minimum deposit set to ${laybuyPercent}%`
    );
  };

  // NEW: tell the idle auto-logout whether a sale is in progress (items on the receipt)
  useEffect(() => {
    setSaleInProgress(receiptItems.length > 0);
    return () => setSaleInProgress(false); // leaving this screen: nothing is being sold any more
  }, [receiptItems.length]);
  // Fetch items when a category is selected
  useEffect(() => {
    if (selectedCategoryId) {
      const fetchItems = async () => {
        setLoadingItems(true);
        setError(null);
        try {
          const response = await fetch(`${import.meta.env.VITE_CATEGORIES_SERVICE_URL}api/get-items/${selectedCategoryId}`, {
            credentials: 'include',
             headers: { 'Content-Type': 'application/json',
          'authorization': `Bearer ${localStorage.getItem("token")}`


         }, // Include credentials (cookies, auth headers)
          });

          if (!response.ok) {
            throw new Error(`HTTP error! Status: ${response.status}`);
          }

          const data = await response.json();

          // Check if the data is an array
          if (Array.isArray(data)) {
            // NEW: Add categoryId to each item for deduction
            const itemsWithCategory = data.map((item: any) => ({
              ...item,
              categoryId: selectedCategoryId
            }));
            setItems(itemsWithCategory);
          } else {
            setError('Invalid data format: Expected an array of items');
          }
        } catch (error) {
          console.error('Failed to fetch items:', error);
          setError('Failed to fetch items. Please try again later.');
        } finally {
          setLoadingItems(false);
        }
      };

      fetchItems();
    }
  }, [selectedCategoryId]);

  // NEW: calls GET /bulk/search. In scan-only mode only exact codes are returned (codesOnly=true)
  const runSearch = async (term: string, signal?: AbortSignal): Promise<SearchResult[]> => {
    const response = await fetch(
      `${import.meta.env.VITE_CATEGORIES_SERVICE_URL}api/bulk/search?q=${encodeURIComponent(term)}&codesOnly=${scanOnlyMode}`,
      {
        signal,
        headers: {
          'Content-Type': 'application/json',
          'authorization': `Bearer ${localStorage.getItem("token")}`,
        },
      }
    );

    if (!response.ok) {
      throw new Error(`HTTP error! Status: ${response.status}`);
    }

    const data = await response.json();
    return Array.isArray(data.results) ? data.results : [];
  };

  // NEW: debounced search as the cashier types
  useEffect(() => {
    const term = searchTerm.trim();

    if (!term) {
      setSearchResults([]);
      setSearchLoading(false);
      return;
    }

    const controller = new AbortController();
    setSearchLoading(true);

    const timer = setTimeout(async () => {
      try {
        const results = await runSearch(term, controller.signal);
        setSearchResults(results);
      } catch (err: any) {
        if (err.name !== 'AbortError') {
          console.error('Search failed:', err);
          setSearchResults([]);
        }
      } finally {
        if (!controller.signal.aborted) setSearchLoading(false);
      }
    }, 250);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchTerm, scanOnlyMode]);

  const handleSelectCategory = (categoryId: string) => {
    setSelectedCategoryId(categoryId);
  };

  const handleSelectItem = (item: Item) => {
  
    setSelectedItem(item);
    setShowNumberPad(true);
  };

  // NEW: tapping a search result opens the quantity pad, same as clicking an item manually.
  // The search term is kept so the cashier can add another flavour from the same search.
  const handleSelectSearchResult = (result: SearchResult) => {
    handleSelectItem({
      _id: result._id,
      name: result.name,
      sellingPrice: result.sellingPrice,
      categoryId: result.categoryId,
    });
  };

  const handleConfirmQuantity = (quantity: number) => {
    if (selectedItem) {
      addItem(selectedItem, quantity);
    }
    setShowNumberPad(false);
  };

  // Handler for item discount
  const handleItemDiscount = (itemId: string) => {
    setDiscountItemId(itemId);
    setShowDiscountPad(true);
  };

  // Handler for confirming discount amount (records the current seller)
  const handleConfirmDiscount = (amount: number) => {
    if (discountItemId) {
      applyItemDiscount(discountItemId, amount, sellerName);
    }
    setShowDiscountPad(false);
    setDiscountItemId(null);
  };

  // NEW: global discount wrapper (records the current seller)
  const handleGlobalDiscount = (percentage: number) => {
    applyGlobalDiscount(percentage, sellerName);
  };

const handleBarcodeScan = async (code: string) => {
  setScanLookupLoading(true);

  try {
    const response = await fetch(
      `${import.meta.env.VITE_CATEGORIES_SERVICE_URL}api/bulk/lookup-barcode/${encodeURIComponent(code)}?sellerName=${encodeURIComponent(sellerName)}`,
      {
        headers: {
          'Content-Type': 'application/json',
          'authorization': `Bearer ${localStorage.getItem("token")}`,
        },
      }
    );

    const data = await response.json();

    if (data.found) {
      // Build an Item matching what handleSelectItem expects,
      // then reuse the EXACT same flow as clicking an item manually
      const scannedItem: Item = {
        _id: data.item._id,
        name: data.item.name,
        sellingPrice: data.item.sellingPrice,
        categoryId: data.categoryId,
      };

      toast.success(`Scanned: ${data.item.name}`);
      handleSelectItem(scannedItem); // opens NumberPad, same as manual click
    } else {
      toast.warning('No match found for this code in your inventory.');
    }
  } catch (error) {
    console.error('Barcode lookup error:', error);
    toast.error('Could not look up barcode. Please try again.');
  } finally {
    setScanLookupLoading(false);
  }
};

  // NEW: pressing Enter in the search box. A hardware barcode scanner types the code and
  // presses Enter, and a cashier can type a custom code like 3452 and press Enter.
  // If the text is an exact barcode / custom code we go through the normal scan flow
  // (so it is logged against the seller). Otherwise the result list stays on screen.
  const handleSearchKeyDown = async (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();

    const term = searchTerm.trim();
    if (!term) return;

    try {
      const results = await runSearch(term);

      if (results.length > 0 && results[0].matchType === 'code') {
        setSearchTerm('');
        await handleBarcodeScan(term);
      } else if (results.length === 0) {
        toast.warning('No items match that search.');
      }
    } catch (err) {
      console.error('Search failed:', err);
      toast.error('Search failed. Please try again.');
    }
  };

  // NEW: Direct API call to process sale and deduct inventory (no Redux needed).
  // sellerName and saleRef are sent so the stock history shows who sold it and ties it to the receipt.
  const processSaleDirect = async (
    soldItems: { categoryId: string; itemId: string; soldQuantity: number }[],
    paymentMethod: string,
    saleRef: string
  ) => {
    try {
      const response = await fetch(`${import.meta.env.VITE_CATEGORIES_SERVICE_URL}api/process-sale`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json',
          'authorization': `Bearer ${localStorage.getItem("token")}`


         },
        body: JSON.stringify({ soldItems, paymentMethod, sellerName, saleRef }),
      });

      if (!response.ok) {
        const errorData = await response.json();
        throw new Error(errorData.message || 'Failed to process sale');
      }

      const result = await response.json();
      console.log('Inventory updated:', result);
      toast.info('Inventory updated successfully!');
      return result;
    } catch (error: any) {
      console.error('Process sale error:', error);
      throw error; // Re-throw for handling in submit
    }
  };
// UPDATED: choosing Lay-buy now also receives the customer details from the modal,
// then opens the deposit-method popup straight after the due date
const handlePaymentMethodSelect = (
  method: string,
  details?: { dueDate?: string; customer?: LaybuyCustomer }
) => {
  setPaymentMethod(method);
  setDepositMethod(''); // any change of payment method starts the deposit choice fresh

  if (method === 'Lay-buy' && details?.dueDate) {
    setSaleType('laybuy');
    setLaybuyDueDate(details.dueDate);
    setLaybuyCustomer(details.customer ?? null); // NEW
    setLaybuyPercent(laybuyDefaultPercent); // NEW: every lay-buy starts on this device's default minimum deposit
    setShowPaymentModal(false);
    setShowDepositModal(true);
    toast.info('Lay-buy: now choose how the deposit is paid');
    return;
  }

  setSaleType('full');
  setLaybuyDueDate(null);
  setLaybuyCustomer(null); // NEW
  setShowPaymentModal(false);
  toast.info(`Payment method: ${method}`);
};

// NEW: deposit method picked
const handleDepositMethodSelect = (method: string) => {
  setDepositMethod(method);
  setShowDepositModal(false);
  toast.info(`Deposit paid by: ${method}`);
};

// ───────────── split payment (NEW) ─────────────

// what is still owing while the split popup is open (in cents)
const splitAppliedCents = splitLines.reduce((sum, l) => sum + toCents(l.applied), 0);
const splitRemainingCents = Math.max(toCents(total) - splitAppliedCents, 0);

const resetSplitState = () => {
  setShowSplitModal(false);
  setSplitLines([]);
  setSplitMethod(null);
  setSplitAmountText('');
  setSplitError(null);
};

// cashier picked the method for the next payment; the amount box starts at the full balance
const handleSplitMethodPick = (method: string) => {
  setSplitMethod(method);
  setSplitAmountText((splitRemainingCents / 100).toFixed(2));
  setSplitError(null);
};

// cashier confirmed the amount received for the chosen method
const handleSplitConfirmAmount = () => {
  if (!splitMethod) return;

  const amount = Number(splitAmountText);
  const amountCents = toCents(amount);

  if (!Number.isFinite(amount) || amountCents <= 0) {
    setSplitError('Enter the amount received');
    return;
  }

  const isCash = splitMethod === 'Cash';

  // only cash can give change
  if (!isCash && amountCents > splitRemainingCents) {
    setSplitError(`Only cash can give change. Enter up to BWP ${(splitRemainingCents / 100).toFixed(2)} for ${splitMethod}.`);
    return;
  }

  const appliedCents = Math.min(amountCents, splitRemainingCents);
  const remainingAfter = splitRemainingCents - appliedCents;
  const nextLines: SplitLine[] = [
    ...splitLines,
    { method: splitMethod, applied: fromCents(appliedCents), tendered: fromCents(amountCents) },
  ];

  if (remainingAfter > 0) {
    if (nextLines.length >= MAX_PAYMENT_LINES) {
      setSplitError(`A sale can be split across at most ${MAX_PAYMENT_LINES} payments.`);
      return;
    }
    // still short: collect another payment for what is left
    setSplitLines(nextLines);
    setSplitMethod(null);
    setSplitAmountText('');
    setSplitError(null);
    return;
  }

  // fully paid: close the popup and save the receipt
  const paymentLines: PaymentLine[] = nextLines.map((l) => ({ method: l.method, amount: l.applied }));
  const tenderedTotal = fromCents(nextLines.reduce((sum, l) => sum + toCents(l.tendered), 0));
  resetSplitState();
  void performSubmit(paymentLines, tenderedTotal);
};

// Handler for submitting the receipt.
// Everything that can be checked on screen is checked HERE, before stock is deducted,
// so a receipt the server would refuse never leaves the stock changed.
const handleSubmitReceipt = async () => {
  if (receiptItems.length === 0 || receiptItems.every(item => item.quantity === 0)) {
    toast.warning('Cannot submit an empty receipt');
    return;
  }
  // NEW: a payment method must be chosen before the receipt can go through.
  // Reminds the cashier and opens the Payment modal for them.
  if (!paymentMethod) {
    toast.warning('Tap Payment and choose how the customer paid before composing the receipt.');
    setShowPaymentModal(true);
    return;
  }
  // NEW: lay-buy specific guardrails, mirrors backend validation
  if (saleType === 'laybuy') {
    if (!laybuyDueDate) {
      toast.warning('Please choose a due date for this lay-buy');
      return;
    }
    if (cashPaid <= 0) {
      toast.warning('A deposit is required to start a lay-buy sale');
      return;
    }
    if (cashPaid >= total) {
      toast.warning('Deposit covers the full total — choose a normal payment method instead');
      return;
    }
    // NEW: the deposit must reach the chosen minimum percentage of the total (frontend only)
    if (laybuyMinDepositCents > 0 && toCents(cashPaid) < laybuyMinDepositCents) {
      toast.warning(
        `Minimum deposit is ${laybuyPercent}% of the total: BWP ${(laybuyMinDepositCents / 100).toFixed(2)}. Enter at least that, or choose "No minimum".`
      );
      return;
    }
    // NEW: the deposit must say how it was paid
    if (!depositMethod) {
      toast.warning('Choose how the deposit was paid');
      setShowDepositModal(true);
      return;
    }
    // NEW: the customer details come from the Lay-buy step of the payment popup
    if (!laybuyCustomer) {
      toast.warning('Customer details are missing. Tap Payment and choose Lay-buy again.');
      setShowPaymentModal(true);
      return;
    }

    await performSubmit(null, cashPaid);
    return;
  }

  // NEW: a normal sale must be paid in full
  const totalCents = toCents(total);
  const paidCents = toCents(cashPaid);

  if (totalCents > 0 && paidCents <= 0) {
    toast.warning('Enter the amount the customer paid.');
    return;
  }

  // paid less than the total: ask how the balance is paid (split payment)
  if (paidCents < totalCents) {
    setSplitLines([{ method: paymentMethod, applied: cashPaid, tendered: cashPaid }]);
    setSplitMethod(null);
    setSplitAmountText('');
    setSplitError(null);
    setShowSplitModal(true);
    return;
  }

  // paid more than the total: only cash can give change
  if (paidCents > totalCents && paymentMethod !== 'Cash') {
    toast.warning(
      `Only cash can give change. For ${paymentMethod}, enter exactly BWP ${(totalCents / 100).toFixed(2)}.`
    );
    return;
  }

  await performSubmit([{ method: paymentMethod, amount: fromCents(totalCents) }], cashPaid);
};

// NEW: deducts stock and saves the receipt.
//   paymentLines = how a normal sale was paid (null for a lay-buy)
//   tenderedAmount = everything the customer handed over (stored as cashPaid)
const performSubmit = async (paymentLines: PaymentLine[] | null, tenderedAmount: number) => {
  const firstMethod = paymentLines && paymentLines.length > 0 ? paymentLines[0].method : paymentMethod;

  setSubmitting(true);
  
  try {
    // NEW: Build soldItems for inventory deduction
    const soldItems = receiptItems.map(rItem => ({
      categoryId: rItem.categoryId,
      itemId: rItem.itemId,
      soldQuantity: rItem.quantity
    }));

    // NEW: a fingerprint of exactly what is being sold, so a retry can tell it is the same sale
    const saleSignature = JSON.stringify(soldItems);

    // The items were changed after a failed attempt: stock for the earlier attempt is already gone
    if (stockDeductedForRef.current && stockDeductedForRef.current !== saleSignature) {
      toast.warning(
        'Stock was already updated for an earlier attempt of this sale, before the items were changed. Please tell the owner so the stock can be corrected.',
        { autoClose: 15000 }
      );
      stockDeductedForRef.current = '';
      saleRefRef.current = ''; // NEW: the changed sale gets its own reference
    }

    // NEW: one reference per sale, kept across retries of the same sale
    if (!saleRefRef.current) saleRefRef.current = newSaleRef();

    if (stockDeductedForRef.current === saleSignature) {
      // Same sale as the failed attempt: stock was already deducted, so do NOT deduct again
      toast.info('Stock was already updated for this sale. Saving the receipt again.');
    } else {
      // Process sale to deduct inventory (backend handles stock check)
      await processSaleDirect(soldItems, firstMethod, saleRefRef.current);
      stockDeductedForRef.current = saleSignature; // stock is now deducted for exactly this sale
    }

    // Prepare receipt data (keep your existing sales logging)
    const receiptData = {
      items: receiptItems, // each item now carries discountBy
      subtotal,
      vat,
      discount: discountAmount,
      discountedBy: discountAmount > 0 ? discountedBy : [], // NEW: sellers who gave a discount
      total,
      cashPaid: tenderedAmount, // NEW: everything handed over, across all payment methods
      change: tenderedAmount - total,
      paymentMethod: firstMethod, // NEW: for a split payment, the first method
      payments: paymentLines ?? undefined, // NEW: how a normal sale was paid (amounts add up to the total)
      saleType,
      vatEnabled, // NEW // NEW
      dueDate: laybuyDueDate, // NEW
      depositMethod: saleType === 'laybuy' ? depositMethod : undefined, // NEW
      seller: sellerName, // NEW
      saleRef: saleRefRef.current, // NEW: ties this receipt to its stock history rows
      customer: saleType === 'laybuy' ? laybuyCustomer : undefined, // NEW
    };
    
    // Send to backend
    const response = await fetch(`${import.meta.env.VITE_CATEGORY_RECEIPTS_SERVICE_URL}api/submit-receipt`, {
      method: 'POST',
       headers: { 'Content-Type': 'application/json',
        'authorization': `Bearer ${localStorage.getItem("token")}`


       },
      credentials: 'include',
      body: JSON.stringify(receiptData),
    });
    
    if (!response.ok) {
      // NEW: keep the server's own reason (e.g. "Payment is short by ...") so it can be shown
      let serverMessage = '';
      try {
        const errBody = await response.json();
        serverMessage = typeof errBody?.message === 'string' ? errBody.message : '';
      } catch {
        // body was not JSON; fall back to the status code below
      }
      const err: any = new Error(serverMessage || `HTTP error! Status: ${response.status}`);
      err.serverMessage = serverMessage;
      throw err;
    }

    // NEW: the receipt is saved, so nothing is pending any more
    stockDeductedForRef.current = '';
    saleRefRef.current = ''; // NEW: the next sale starts with a fresh reference
    
    // Clear receipt after successful submission
    clearReceipt();
    // NEW: reset lay-buy state alongside the rest of the receipt
    setSaleType('full');
    setLaybuyDueDate(null);
    setLaybuyCustomer(null); // NEW
    setLaybuyPercent(laybuyDefaultPercent); // NEW
    setDepositMethod(''); // NEW
    setPaymentMethod('');
    resetSplitState(); // NEW
    toast.success('Receipt submitted successfully!');
    navigate("/current-receipt")
  } catch (error: any) {
    console.error('Failed to submit receipt:', error);
    // Handle e.g., insufficient stock from backend
    if (error.message?.includes('Insufficient stock')) {
      toast.error(error.message);
    } else if (stockDeductedForRef.current) {
      // NEW: stock WAS deducted but the receipt did not save. Tell the cashier exactly what to do.
      toast.error(
        `Stock was updated but the receipt did not save${error.serverMessage ? ` (${error.serverMessage})` : ''}. Keep the items as they are and tap Compose Receipt again.`,
        { autoClose: 10000 }
      );
    } else if (error.serverMessage) {
      toast.error(error.serverMessage);
    } else {
      toast.error('Failed to submit receipt. Please try again.');
    }
  } finally {
    setSubmitting(false);
  }
};

  const hasSearch = searchTerm.trim().length > 0;

  // NEW: small helpers for the split popup display
  const splitAmountNumber = Number(splitAmountText) || 0;
  const splitChangeCents =
    splitMethod === 'Cash' ? Math.max(toCents(splitAmountNumber) - splitRemainingCents, 0) : 0;

  return (
    <div className={styles.posContainer}>
      {/*style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.9rem', margin: '6px 0' }}*/}
      <div className={styles.receiptSection}>
         {status && <p className={styles.statusPrinter}>Status: {status}</p>}
          <label  className={styles.vatLabel} >
          <input
            type="checkbox"
            checked={vatEnabled}
            onChange={(e) => handleVatToggle(e.target.checked)}
          />
          Charge VAT (14%)
        </label>
        <Receipt
          items={receiptItems}
          subtotal={subtotal}
          vat={vat}
          discount={discountAmount}
          total={total}
          cashPaid={cashPaid}
          change={change}
          onCashPaidChange={updateCashPaid}
          onRemoveItem={removeItem}
          onItemDiscount={handleItemDiscount}
          onApplyGlobalDiscount={handleGlobalDiscount}
          saleType={saleType}
          dueDate={laybuyDueDate}
            vatEnabled={vatEnabled}   
        />

        {/* NEW: minimum lay-buy deposit picker (frontend only). Shown once Lay-buy is chosen. */}
        {saleType === 'laybuy' && (
          <div className={styles.laybuyPicker}>
            <div className={styles.laybuyPickerHeader}>
              <span className={styles.laybuyPickerTitle}>Minimum deposit</span>
              <span className={styles.laybuyPickerTotal}>Total BWP {total.toFixed(2)}</span>
            </div>

            <div className={styles.laybuyChips} role="group" aria-label="Minimum deposit percentage">
              {LAYBUY_PERCENTS.map((p) => (
                <button
                  key={p}
                  type="button"
                  aria-pressed={laybuyPercent === p}
                  className={`${styles.laybuyChip} ${laybuyPercent === p ? styles.laybuyChipActive : ''}`}
                  onClick={() => setLaybuyPercent(p)}
                >
                  {p}%{laybuyDefaultPercent === p ? ' ★' : ''}
                </button>
              ))}
              <button
                type="button"
                aria-pressed={laybuyPercent === 0}
                className={`${styles.laybuyChip} ${styles.laybuyChipWide} ${laybuyPercent === 0 ? styles.laybuyChipActive : ''}`}
                onClick={() => setLaybuyPercent(0)}
              >
                No minimum{laybuyDefaultPercent === 0 ? ' ★' : ''}
              </button>
            </div>

            {laybuyPercent > 0 ? (
              <>
                <div className={styles.laybuySummary}>
                  <span className={styles.laybuySummaryLabel}>Deposit needed ({laybuyPercent}%)</span>
                  <span className={styles.laybuySummaryAmount}>BWP {(laybuyMinDepositCents / 100).toFixed(2)}</span>
                </div>
                {laybuyMinDepositCents > 0 && (
                  <p
                    className={`${styles.laybuyStatus} ${
                      toCents(cashPaid) < laybuyMinDepositCents ? styles.laybuyStatusShort : styles.laybuyStatusOk
                    }`}
                  >
                    {toCents(cashPaid) < laybuyMinDepositCents
                      ? `Short by BWP ${((laybuyMinDepositCents - toCents(cashPaid)) / 100).toFixed(2)}`
                      : '✓ Minimum deposit met'}
                  </p>
                )}
              </>
            ) : (
              <p className={styles.laybuyNote}>No minimum deposit for this lay-buy.</p>
            )}

            <div className={styles.laybuyActions}>
              {laybuyPercent > 0 && laybuyMinDepositCents > 0 && (
                <button
                  type="button"
                  className={`${styles.laybuyActionBtn} ${styles.laybuyActionPrimary}`}
                  onClick={() => updateCashPaid(fromCents(laybuyMinDepositCents))}
                >
                  Set deposit to BWP {(laybuyMinDepositCents / 100).toFixed(2)}
                </button>
              )}
              {laybuyPercent !== laybuyDefaultPercent && (
                <button type="button" className={styles.laybuyActionBtn} onClick={handleMakePercentDefault}>
                  Make {laybuyPercent === 0 ? 'No minimum' : `${laybuyPercent}%`} my default
                </button>
              )}
            </div>
          </div>
        )}
        
        {/* Add the compose button and related controls */}
        <div className={styles.receiptActions}>
          <button 
            className={styles.composeButton}
            onClick={handleSubmitReceipt}
            disabled={submitting || receiptItems.length === 0}
            
          >
            {submitting ? 'Submitting...' : 'Compose Receipt'}
          </button>
          <Link to="/current-receipt">
             <button className={styles.recent} >Recent</button>
             </Link>
             <Link to="/laybuy-receipts">
             <button className={styles.laybuy} >Laybuys</button>
             </Link>
            <button
          className={styles.drawer}
          style={!paymentMethod && receiptItems.length > 0 ? { outline: '2px solid #dc2626' } : undefined}
          onClick={() => setShowPaymentModal(true)}
        >
          {paymentMethod
            ? `Payment: ${paymentMethod}${saleType === 'laybuy' && depositMethod ? ` (${depositMethod})` : ''}`
            : 'Payment'}
        </button>
            
         
        </div>
      </div>
  
     <div className={styles.categoriesSection}>
  <div className={styles.categoriesHeader}>
    <button
      className={styles.scanToggleButton}
      onClick={() => setShowScanner(!showScanner)}
    >
      {showScanner ? 'Close Scanner' : '📷 Scan Barcode'}
    </button>
    {showScanner && (
      <p className={styles.scannerNote}>
        ⚠️ Best used on a laptop or desktop while plugged in — continuous camera use drains mobile batteries quickly.
      </p>
    )}

    {/* NEW: search / filter — name, category, barcode or custom code */}
    <div className={styles.searchWrapper}>
      <input
        type="text"
        className={styles.searchInput}
        placeholder={scanOnlyMode ? 'Type barcode or custom code…' : '🔍 Search name, category, barcode or code…'}
        value={searchTerm}
        onChange={(e) => setSearchTerm(e.target.value)}
        onKeyDown={handleSearchKeyDown}
        autoComplete="off"
      />
      {searchTerm && (
        <button
          type="button"
          className={styles.clearSearch}
          onClick={() => setSearchTerm('')}
          aria-label="Clear search"
        >
          ✕
        </button>
      )}
    </div>
  </div>

  {/* NEW: search results replace the category list while the box has text */}
  {hasSearch && (
    <div className={styles.searchResults}>
      {searchLoading && searchResults.length === 0 && (
        <p className={styles.searchEmpty}>Searching...</p>
      )}
      {!searchLoading && searchResults.length === 0 && (
        <p className={styles.searchEmpty}>
          {scanOnlyMode
            ? 'No item with that barcode or code.'
            : 'No matches. Try a different name, barcode or code.'}
        </p>
      )}
      {searchResults.map((result) => (
        <button
          type="button"
          key={`${result.categoryId}-${result._id}`}
          className={styles.searchResultItem}
          onClick={() => handleSelectSearchResult(result)}
        >
          <span className={styles.searchResultName}>{result.name}</span>
          <span className={styles.searchResultMeta}>
            {result.categoryName} · P{Number(result.sellingPrice).toFixed(2)} ·{' '}
            {result.quantity > 0 ? `Qty: ${result.quantity}` : <span className={styles.outOfStock}>Out of stock</span>}
          </span>
          {(result.customCode || result.barcode) && (
            <span className={styles.codeBadge}>{result.customCode || result.barcode}</span>
          )}
        </button>
      ))}
    </div>
  )}

  {/* Scanner / category list stay mounted (display: contents keeps layout identical) so the camera doesn't restart while typing */}
  <div style={{ display: hasSearch ? 'none' : 'contents' }}>
    {showScanner || scanOnlyMode ? (
      <BarcodeScanner onScan={handleBarcodeScan} isActive={showScanner || scanOnlyMode} />
    ) : (
      <CategoryLists onSelectCategory={handleSelectCategory} />
    )}
  </div>
</div>
  
      <div className={styles.itemsSection}>
        {selectedCategoryId && (
          <>
            {loadingItems && <div className={styles.loading}>Loading items...</div>}
            {error && <div className={styles.error}>{error}</div>}
            <ItemsList
  items={items}
  onSelectItem={(item) => {
    if (scanOnlyMode) {
      toast.warning('Scan-only mode is on — please scan the barcode to add this item.');
      return;
    }
    handleSelectItem(item);
  }}
/>
          </>
        )}
      </div>
  
      {showNumberPad && (
        <NumberPad
          onClose={() => setShowNumberPad(false)}
          onConfirm={handleConfirmQuantity}
          title="Enter Quantity"
        />
      )}
      {showPaymentModal && (
  <PaymentMethodModal
    onSelect={handlePaymentMethodSelect}
    onClose={() => setShowPaymentModal(false)}
  />
)}
      {/* NEW: how was the lay-buy deposit paid? */}
      {showDepositModal && (
        <div className={styles.depositOverlay} onClick={() => setShowDepositModal(false)}>
          <div className={styles.depositModal} onClick={(e) => e.stopPropagation()}>
            <h3 className={styles.depositTitle}>How was the deposit paid?</h3>
            {DEPOSIT_METHODS.map((method) => (
              <button
                key={method}
                type="button"
                className={styles.depositOption}
                onClick={() => handleDepositMethodSelect(method)}
              >
                {method}
              </button>
            ))}
            <button
              type="button"
              className={styles.depositCancel}
              onClick={() => setShowDepositModal(false)}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      {/* NEW: split payment — the amount paid is less than the total, so collect the balance.
          Reuses the deposit popup styles; clicking outside does NOT close it, so a half-finished
          payment can't be dismissed by accident. */}
      {showSplitModal && (
        <div className={styles.depositOverlay}>
          <div className={styles.depositModal} onClick={(e) => e.stopPropagation()}>
            <h3 className={styles.depositTitle}>Balance still to pay</h3>
            <p style={{ fontSize: '1.4rem', fontWeight: 700, margin: '4px 0 8px', textAlign: 'center' }}>
              BWP {(splitRemainingCents / 100).toFixed(2)}
            </p>

            {/* what has been paid so far */}
            <div style={{ fontSize: '0.9rem', marginBottom: '10px' }}>
              {splitLines.map((l, i) => (
                <div key={i} style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span>Paid by {l.method}</span>
                  <span>BWP {l.applied.toFixed(2)}</span>
                </div>
              ))}
            </div>

            {!splitMethod ? (
              <>
                <p style={{ fontSize: '0.9rem', margin: '0 0 6px' }}>How is the balance paid?</p>
                {DEPOSIT_METHODS.map((method) => (
                  <button
                    key={method}
                    type="button"
                    className={styles.depositOption}
                    onClick={() => handleSplitMethodPick(method)}
                  >
                    {method}
                  </button>
                ))}
                <button type="button" className={styles.depositCancel} onClick={resetSplitState}>
                  Cancel
                </button>
              </>
            ) : (
              <>
                <p style={{ fontSize: '0.95rem', fontWeight: 600, margin: '0 0 4px' }}>{splitMethod}</p>
                <label style={{ fontSize: '0.85rem' }}>
                  {splitMethod === 'Cash' ? 'Cash received (BWP)' : 'Amount paid (BWP)'}
                </label>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  autoFocus
                  value={splitAmountText}
                  onChange={(e) => {
                    setSplitAmountText(e.target.value);
                    setSplitError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleSplitConfirmAmount();
                  }}
                  style={{
                    width: '100%',
                    boxSizing: 'border-box',
                    padding: '10px',
                    fontSize: '1.1rem',
                    margin: '6px 0',
                  }}
                />
                {splitMethod === 'Cash' && splitChangeCents > 0 && (
                  <p style={{ margin: '4px 0', fontWeight: 600 }}>
                    Change to give: BWP {(splitChangeCents / 100).toFixed(2)}
                  </p>
                )}
                {splitMethod !== 'Cash' && toCents(splitAmountNumber) > 0 && toCents(splitAmountNumber) < splitRemainingCents && (
                  <p style={{ margin: '4px 0', fontSize: '0.85rem' }}>
                    BWP {((splitRemainingCents - toCents(splitAmountNumber)) / 100).toFixed(2)} will still be owing after this.
                  </p>
                )}
                {splitError && <p style={{ color: '#dc2626', margin: '4px 0' }}>{splitError}</p>}
                <button type="button" className={styles.depositOption} onClick={handleSplitConfirmAmount}>
                  Confirm
                </button>
                <button
                  type="button"
                  className={styles.depositCancel}
                  onClick={() => {
                    setSplitMethod(null);
                    setSplitError(null);
                  }}
                >
                  Back
                </button>
              </>
            )}
          </div>
        </div>
      )}
      {/* Add NumberPad for discounts */}
      {showDiscountPad && (
        <NumberPad
          title="Enter Discount Amount"
          onClose={() => {
            setShowDiscountPad(false);
            setDiscountItemId(null);
          }}
          onConfirm={handleConfirmDiscount}
        />
      )}
    </div>
  );
};

export default POSContainer;
