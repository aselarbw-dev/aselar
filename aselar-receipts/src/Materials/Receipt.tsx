import React, { useState, useEffect } from "react";
import { toast } from "react-toastify";
import receipts from "./Receipt.module.css";
import { FaTrash } from 'react-icons/fa';
import { FaPlus } from 'react-icons/fa';
import { IconContext } from "react-icons";
import { formatNumber } from "../Helperfunctions/formatNumbers";
import { useNavigate, Link } from "react-router-dom";
import Spinner from "../Spinners/Spinner";
import NumericInput from "../utility/NumericInput";
import QuickPaymentModal from "../Payment/QuickPaymentModal"; // NEW

const VAT_RATE = 0.14; // 14% VAT in Botswana

// NEW: suggestions for the "Per" box in services mode (any text is still allowed)
const SERVICE_PERIODS = ['hour', 'day', 'night', 'week', 'month', 'session', 'job'];

interface InputField {
  id: number;
  values: {
    field1: number;
    field2: number;
    field3: string;
    field4: string;
  }
}

interface SubtractionField {
  value: number;
}

interface DiscountData {
  name: string;
  value: number;
  isPercentage: boolean;
}

// MOVED OUT of Receipt so it's a stable component reference across renders —
// this stops the input from losing focus (and appearing to "freeze") on every keystroke.
interface DiscountPopupProps {
  discount: DiscountData;
  setDiscount: React.Dispatch<React.SetStateAction<DiscountData>>;
  setShowDiscountPopup: React.Dispatch<React.SetStateAction<boolean>>;
}

const DiscountPopup: React.FC<DiscountPopupProps> = ({ discount, setDiscount, setShowDiscountPopup }) => {
  return (
    <div className={receipts.discountPopup}>
      <div className={receipts.discountContent}>
        <h4>Apply Discount</h4>
        <input
          type="text"
          placeholder="Discount Name"
          value={discount.name}
          onChange={(e) => setDiscount({ ...discount, name: e.target.value })}
        />
        {/* CHANGED: NumericInput so the box isn't stuck showing "0" */}
        <NumericInput
          placeholder="Value"
          value={discount.value}
          onValueChange={(v) => setDiscount({ ...discount, value: v })}
          step="0.01"
          min={0}
        />
        <label>
          <input
            type="checkbox"
            checked={discount.isPercentage}
            onChange={(e) => setDiscount({ ...discount, isPercentage: e.target.checked })}
          />
          Percentage Discount
        </label>
        <div className={receipts.discountButtons}>
          <button onClick={() => setShowDiscountPopup(false)}>Apply</button>
          <button onClick={() => {
            setDiscount({ name: '', value: 0, isPercentage: false });
            setShowDiscountPopup(false);
          }}>Remove</button>
        </div>
      </div>
    </div>
  );
};

const Receipt: React.FC = () => {
  const [inputs, setInputs] = useState<InputField[]>([]);
  const [subtotal, setSubtotal] = useState<number>(0);
  const [vatAmount, setVatAmount] = useState<number>(0);
  const [totalAfterVat, setTotalAfterVat] = useState<number>(0);
  
  const [show, setShow] = useState<boolean>(false);           // SMS toggle
  const [isSaved, setIsSaved] = useState<boolean>(false);
 
  const [subtraction, setSubtraction] = useState<SubtractionField>({ value: 0 });
  const [loading, setLoading] = useState(false);
  const [showDiscountPopup, setShowDiscountPopup] = useState<boolean>(false);
  
  const [discount, setDiscount] = useState<DiscountData>({
    name: '',
    value: 0,
    isPercentage: false
  });

  // NEW: services mode (sell by rate of time: hour, day, night...). Remembered on this device.
  const [isService, setIsService] = useState<boolean>(
    () => localStorage.getItem('quickReceiptMode') === 'service'
  );
  // NEW: VAT toggle. Same key as the POS screen, so a non-VAT-registered business switches it off once.
  const [vatEnabled, setVatEnabled] = useState<boolean>(
    () => localStorage.getItem('vatEnabled') !== 'false'
  );
  // NEW: how the customer paid (Cash, Swiped...). Required before the receipt can be composed.
  const [paymentMethod, setPaymentMethod] = useState<string>('');
  const [showPaymentModal, setShowPaymentModal] = useState<boolean>(false);
  
  const navigate = useNavigate();
{/*  const showSendersNumber = () => {
    setShow(!show);
  };
*/}

  // NEW: the same fields mean different things in each mode, so only switch with no lines on the receipt
  const handleServiceToggle = (checked: boolean) => {
    if (inputs.length > 0) {
      toast.warning('Remove the current lines before switching between products and services.');
      return;
    }
    setIsService(checked);
    setIsSaved(false);
    localStorage.setItem('quickReceiptMode', checked ? 'service' : 'product');
  };

  // NEW
  const handleVatToggle = (checked: boolean) => {
    setVatEnabled(checked);
    setIsSaved(false);
    localStorage.setItem('vatEnabled', String(checked));
  };

  // NEW: payment method picked in the modal
  const handlePaymentSelect = (method: string) => {
    setPaymentMethod(method);
    setShowPaymentModal(false);
    setIsSaved(false);
  };
 
  const handleAddInputs = () => {
    if (inputs.length > 6) {
      toast.error("Quick Receipts is only for 5 items, use inventory.");
      return;
    }
    const newInputSet: InputField = {
      id: inputs.length,
      values: {
        field1: 0,
        field2: 0,
        field3: '',
        field4: '',
      },
    };
    setInputs([...inputs, newInputSet]);
    setIsSaved(false);
  };

  // CHANGED: receives a number straight from NumericInput
  const handleSubtractionChange = (value: number) => {
    setSubtraction({ value });
  };

  // CHANGED: value can now be a string (text fields) or a number (NumericInput)
  const handleInputChange = (id: number, field: string, value: string | number) => {
    setInputs((prevInputs) =>
      prevInputs.map((input) =>
        input.id === id
          ? {
              ...input,
              values: {
                ...input.values,
                [field]: field === 'field1' || field === 'field2' ? Number(value) || 0 : value,
              },
            }
          : input
      )
    );
  };

  const handleRemoveInput = (id: number) => {
    const updatedInputs = inputs.filter((input) => input.id !== id);
    setInputs(updatedInputs);
  };

  useEffect(() => {
    const calculatedSubtotal = inputs.reduce((acc, input) => acc + input.values.field1 * input.values.field2, 0);
    const calculatedVat = vatEnabled ? calculatedSubtotal * VAT_RATE : 0; // CHANGED: no VAT when switched off
    
    let discountAmount = 0;
    if (discount.value > 0) {
      discountAmount = discount.isPercentage 
        ? (calculatedSubtotal + calculatedVat) * (discount.value / 100)
        : discount.value;
    }
    
    const calculatedTotal = (calculatedSubtotal + calculatedVat) - discountAmount;
    
    setSubtotal(calculatedSubtotal);
    setVatAmount(calculatedVat);
    setTotalAfterVat(calculatedTotal);
  }, [inputs, discount, vatEnabled]);

  useEffect(() => {
    const savedInputs = localStorage.getItem('inputs');
    const savedTotal = localStorage.getItem('total');
    const savedSubtraction = localStorage.getItem('subtraction');
    const savedDiscount = localStorage.getItem('discount');
    // NEW: a saved draft remembers whether it was a products or a services receipt
    const savedType = localStorage.getItem('quickReceiptType');
    // NEW: ...and how the customer paid
    const savedPayment = localStorage.getItem('quickReceiptPayment');

    if (savedInputs) setInputs(JSON.parse(savedInputs));
    if (savedInputs && savedType) setIsService(savedType === 'service');
    if (savedInputs && savedPayment) setPaymentMethod(savedPayment);
    if (savedTotal) setSubtotal(JSON.parse(savedTotal));
    if (savedSubtraction) setSubtraction(JSON.parse(savedSubtraction));
    if (savedDiscount) setDiscount(JSON.parse(savedDiscount));
  }, []);

  const handleSaveData = () => {
    localStorage.setItem('inputs', JSON.stringify(inputs));
    localStorage.setItem('total', JSON.stringify(subtotal));
    localStorage.setItem('vatAmount', JSON.stringify(vatAmount));
    localStorage.setItem('totalAfterVat', JSON.stringify(totalAfterVat));
    localStorage.setItem('subtraction', JSON.stringify(subtraction));
    localStorage.setItem('discount', JSON.stringify(discount));
    localStorage.setItem('quickReceiptType', isService ? 'service' : 'product'); // NEW
    localStorage.setItem('quickReceiptPayment', paymentMethod); // NEW
    setIsSaved(true);
  };

  const submitData = async () => {
    if (inputs.length === 0) {
      toast.error("You cannot submit a receipt without entries.");
      return;
    }

    // NEW: a payment method must be chosen before the receipt can go through
    if (!paymentMethod) {
      toast.warning('Tap Payment and choose how the customer paid before composing the receipt.');
      setShowPaymentModal(true);
      return;
    }

    // NEW: a service line needs a description, a duration and a rate period
    if (isService) {
      const incomplete = inputs.some(
        (i) => !i.values.field3.trim() || !i.values.field4.trim() || i.values.field1 <= 0
      );
      if (incomplete) {
        toast.error("Each service needs a description, a duration and what the rate is per (hour, day, night...).");
        return;
      }
    }
    
    setLoading(true);
    try {
      const finalChange = Math.max(0, subtraction.value - totalAfterVat);
      
      const payload = {
        inputs: inputs.map((input) => input.values),
        subtotal: subtotal,
        vatAmount: vatAmount,
        grandTotal: totalAfterVat,
        cash: subtraction.value,
        change: finalChange,
        receiptType: isService ? 'service' : 'product', // NEW
        vatEnabled, // NEW
        paymentMethod, // NEW
        ...(discount.value > 0 && {
          discountName: discount.name,
          discountValue: discount.value,
          discountType: discount.isPercentage ? "percentage" : "fixed"
        }),
      };
     const token= localStorage.getItem('token');
      const response = await fetch(`${import.meta.env.VITE_RECEIPT_BACKEND_SERVICE_URL}api/quick-receipt`, {
        method: "POST",
        credentials: "include",
        mode: "cors",
                    headers:{ 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(payload),
      });
  
      if (!response.ok) {
        const errData = await response.json();
        throw new Error(errData.error || errData.message || `HTTP ${response.status}: ${response.statusText}`);
      }
  
      const data = await response.json();
      toast.success("Receipt is being prepared, wait to print");
      console.log('Receipt created:', data);
      
      setInputs([]);
setSubtraction({ value: 0 });
setSubtotal(0);
setVatAmount(0);
setTotalAfterVat(0);
setDiscount({ name: '', value: 0, isPercentage: false });
setPaymentMethod(''); // NEW
setShow(false);

// Only clear this component's own draft data — NOT the whole localStorage,
// which would wipe the auth token, user data, and seller name too.
localStorage.removeItem('inputs');
localStorage.removeItem('total');
localStorage.removeItem('vatAmount');
localStorage.removeItem('totalAfterVat');
localStorage.removeItem('subtraction');
localStorage.removeItem('discount');
localStorage.removeItem('quickReceiptType'); // NEW
localStorage.removeItem('quickReceiptPayment'); // NEW

navigate("/receipt-template");
    } catch (error) {
      console.error('Submit error:', error);
      toast.error(`Error submitting receipt: ${error instanceof Error ? error.message : 'Unknown error'}`);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className={receipts.container}>
      {loading && <Spinner />}
      <div className={receipts.mainReceipt}>
        <div className={receipts.receiptTitle}>
          <div></div>
          <h4>{isService ? 'Prepare Service Receipt' : 'Prepare Quick Receipt'}</h4>
          <button
            onClick={handleSaveData}
            className={`${receipts.saveButton} ${isSaved ? receipts.active : receipts.inactive}`}
          >
            {isSaved ? 'Saved!' : 'Save '}
          </button>
        </div>

        {/* NEW: services + VAT toggles */}
        <div className={receipts.modeBar}>
          <label className={receipts.toggleLabel}>
            <input
              type="checkbox"
              checked={isService}
              onChange={(e) => handleServiceToggle(e.target.checked)}
            />
            Services (sell by hour, day, night...)
          </label>
          <label className={receipts.toggleLabel}>
            <input
              type="checkbox"
              checked={vatEnabled}
              onChange={(e) => handleVatToggle(e.target.checked)}
            />
            Charge VAT (14%)
          </label>
        </div>
                   
        <div className={receipts.receiptForm}>
          <div className={receipts.titles}>
            {isService ? (
              <>
                <div className="product"><h4>Service</h4></div>
                <div className="quantity"><h4>Duration</h4></div>
                <div className="unit"><h4>Per</h4></div>
                <div className="price"><h4>Rate(P)</h4></div>
              </>
            ) : (
              <>
                <div className="product"><h4>Product</h4></div>
                <div className="quantity"><h4>Quantity</h4></div>
                <div className="unit"><h4>Unit(kg)</h4></div>
                <div className="price"><h4>Price(P)</h4></div>
              </>
            )}
          </div>

          {/* NEW: suggestions for the "Per" box (services mode) */}
          <datalist id="service-periods">
            {SERVICE_PERIODS.map((p) => (
              <option key={p} value={p} />
            ))}
          </datalist>

          {inputs.map((input) => (
            <div key={input.id} className={receipts.flexInputs}>
              {isService ? (
                <>
                  <input
                    type="text"
                    placeholder="Service e.g. Room, Guard"
                    value={input.values.field3}
                    onChange={(e) => handleInputChange(input.id, 'field3', e.target.value)}
                  />
                  <NumericInput
                    placeholder="duration"
                    value={input.values.field1}
                    onValueChange={(v) => handleInputChange(input.id, 'field1', v)}
                    step="0.01"
                    min={0}
                  />
                  <input
                    type="text"
                    list="service-periods"
                    placeholder="hour / day / night"
                    value={input.values.field4}
                    onChange={(e) => handleInputChange(input.id, 'field4', e.target.value)}
                  />
                  <NumericInput
                    placeholder="Rate"
                    value={input.values.field2}
                    onValueChange={(v) => handleInputChange(input.id, 'field2', v)}
                    step="0.01"
                    min={0}
                  />
                </>
              ) : (
                <>
                  <input
                    type="text"
                    placeholder="Product"
                    value={input.values.field3}
                    onChange={(e) => handleInputChange(input.id, 'field3', e.target.value)}
                  />
                  <NumericInput
                    placeholder="quantity"
                    value={input.values.field1}
                    onValueChange={(v) => handleInputChange(input.id, 'field1', v)}
                    step="0.01"
                    min={0}
                  />
                  <input
                    type="text"
                    placeholder="unit"
                    value={input.values.field4}
                    onChange={(e) => handleInputChange(input.id, 'field4', e.target.value)}
                  />
                  <NumericInput
                    placeholder="Price"
                    value={input.values.field2}
                    onValueChange={(v) => handleInputChange(input.id, 'field2', v)}
                    step="0.01"
                    min={0}
                  />
                </>
              )}
              <IconContext.Provider value={{className: receipts.delete}}>
                <FaTrash color="red" onClick={() => handleRemoveInput(input.id)} />
              </IconContext.Provider>
            </div>
          ))}

          <div className={receipts.calculations}>
            <div className={receipts.total}>
              <h3>Subtotal BWP</h3>
              <div>{formatNumber(subtotal)}</div>
            </div>
            {/* CHANGED: the VAT row only shows when VAT is being charged */}
            {vatEnabled && (
              <div className={receipts.total}>
                <h3>VAT (14%) BWP</h3>
                <div>{formatNumber(vatAmount)}</div>
              </div>
            )}
            {discount.value > 0 && (
              <div className={receipts.total}>
                <h3>Discount ({discount.name}) BWP</h3>
                <div>-{formatNumber(
                  discount.isPercentage 
                    ? (subtotal + vatAmount) * (discount.value / 100)
                    : discount.value
                )}</div>
              </div>
            )}
            <div className={receipts.total}>
              <h3>Total BWP</h3>
              <div>{formatNumber(totalAfterVat)}</div>
            </div>
            <div className={receipts.cash}>
              <h3>Cash BWP</h3>
              <NumericInput
                placeholder="enter cash received"
                value={subtraction.value}
                onValueChange={handleSubtractionChange}
                step="0.01"
                min={0}
              />
            </div>
            <div className={receipts.balance}>
              <h3>Balance BWP</h3>
              <div>{formatNumber(subtraction.value - totalAfterVat)}</div>
            </div>
          </div>

          <div className={receipts.buttons}>
            <button className={receipts.print} onClick={submitData}>
              Compose 
            </button>
  {/* <button 
              className={receipts.sms} 
              onClick={showSendersNumber}
            >
              SMS
            </button>*/}
            

            <button 
              className={receipts.sms} 
              onClick={() => setShowDiscountPopup(true)}
            >
              Discounts
            </button>

            {/* NEW: how did the customer pay? Red outline reminds the cashier until one is chosen. */}
            <button
              className={receipts.sms}
              style={!paymentMethod && inputs.length > 0 ? { outline: '2px solid #dc2626' } : undefined}
              onClick={() => setShowPaymentModal(true)}
            >
              {paymentMethod ? `Payment: ${paymentMethod}` : 'Payment'}
            </button>
           
            <button className={receipts.addCell} onClick={handleAddInputs}>
              <FaPlus/>  
              Cell
            </button>

            <Link to="/receipt-template">
              <button className={receipts.sales}>Recent</button>
            </Link>
            
            <div className={receipts.tooltipContainer}>
              <Link to='/generative-scanner' className={receipts.hoverTrigger}>
                <button className={receipts.sales}>Sell</button>
              </Link>
              <div className={receipts.tooltip}>
                <h5 className={receipts.smallPop}>Generate Receipt</h5>
                <p>Proceed to prepare a receipt with inventory.</p>
              </div>
            </div>
          </div>

          {show && (
            <div className={receipts.senders}>
              <input type="number" placeholder='enter number'/>
              <button>Data</button>
            </div>
          )}
        </div>
      </div>

      {showDiscountPopup && (
        <DiscountPopup
          discount={discount}
          setDiscount={setDiscount}
          setShowDiscountPopup={setShowDiscountPopup}
        />
      )}

      {/* NEW */}
      {showPaymentModal && (
        <QuickPaymentModal
          selected={paymentMethod}
          onSelect={handlePaymentSelect}
          onClose={() => setShowPaymentModal(false)}
        />
      )}
    </div>
  );
};

export default Receipt;