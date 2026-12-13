import React,{useState,useEffect,useMemo} from 'react'
import styles from "./Invoice.module.css"
import { FaTrash } from 'react-icons/fa'
import { FaPlus } from 'react-icons/fa'
import { FaFilePdf } from 'react-icons/fa'
import { IconContext } from 'react-icons'
import {toast} from "react-toastify"
import { useNavigate,Link } from 'react-router-dom'
import ReceiverForm from '../Receivers/ReceiversForm'
import NumericInput from '../utility/NumericInput'

type Direction = 'output' | 'input'
type TaxCategory = 'standard' | 'zero' | 'exempt'
type RateSource = 'none' | 'api' | 'manual'

interface invoiceFields{
  id:number,
  services:{
    field1:string,
    field2:string,
    field3:number,
    field4:number,
    taxCategory:TaxCategory
  }
}

// VITE_INVOICE_SERVICE_URL is the plain address of the invoice service (with or without a trailing slash,
// and without "/api"). Everything below calls `${API_BASE}/something`.
const API_BASE = `${String(import.meta.env.VITE_INVOICE_SERVICE_URL || 'http://localhost:5004').replace(/\/+$/, '')}/api`

// The login cookie does not travel between different addresses in production, so the saved token is also sent as a header
const authHeaders = (): Record<string, string> => {
  const token = localStorage.getItem('token')
  return token ? { Authorization: `Bearer ${token}` } : {}
}

const VAT_RATE = 0.14
const CURRENCIES = ['BWP','USD','ZAR','EUR','GBP','CNY']

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100

const todayLocal = () => {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const Invoice:React.FC = () => {
  const [fields,setFields]=useState<invoiceFields[]>([])
  const [showReceiverForm, setShowReceiverForm] = useState(false);
  const handleReceiverFormSubmit = () => {
    setShowReceiverForm(!showReceiverForm);
  }
  const [isSaved,setIsSaved]=useState<boolean>(false)
  const navigate=useNavigate()

  // ── Tax invoice header state ──
  const [direction,setDirection]=useState<Direction>('output')
  const [invoiceDate,setInvoiceDate]=useState<string>(todayLocal())
  const [counterpartyName,setCounterpartyName]=useState('')
  const [counterpartyTin,setCounterpartyTin]=useState('')
  const [supplierInvoiceNumber,setSupplierInvoiceNumber]=useState('')
  const [currency,setCurrency]=useState('BWP')
  const [exchangeRate,setExchangeRate]=useState<number>(1)
  const [rateSource,setRateSource]=useState<RateSource>('none')
  const [rateLoading,setRateLoading]=useState(false)
  const [purchaseType,setPurchaseType]=useState<'local'|'imported'>('local')
  const [reverseCharge,setReverseCharge]=useState(false)
  // Imported purchases: where the supplier is based, and the VAT actually paid at customs.
  // customsVat is text so that empty ("not entered": keep the 14% estimate) differs from 0.
  const [supplierCountry,setSupplierCountry]=useState('')
  const [customsVat,setCustomsVat]=useState('')

  const isInput = direction === 'input'
  const isReverse = isInput && purchaseType === 'imported' && reverseCharge
  const isImported = isInput && purchaseType === 'imported'
  // Customs VAT only exists for imported goods (not reverse-charge services)
  const customsApplies = isImported && !reverseCharge
  const customsText = customsVat.trim()
  const customsValid = customsText !== '' && Number.isFinite(Number(customsText)) && Number(customsText) >= 0
  const customsEntered = customsApplies && customsValid
  const partyLabel = isInput ? 'Supplier' : 'Customer'

  // add inputs
  const handleInputs=()=>{
    if(fields.length>7){
      toast.error("Invoice has a maximum of 8 entries")
      return
     }
    const addInputs:invoiceFields={
      id: fields.length ? Math.max(...fields.map(f => f.id)) + 1 : 0,
      services:{
        field1:"",
        field2:"",
        field3:0,
        field4:0,
        taxCategory:'standard'
      }
   }
   setFields([...fields,addInputs])
   setIsSaved(false)
  }

  // restore saved draft
  useEffect(()=>{
    const savedFields = localStorage.getItem('fields');
    const savedMeta = localStorage.getItem('invoiceMeta');

    if (savedFields) {
      const parsed = JSON.parse(savedFields) as invoiceFields[]
      // older drafts have no taxCategory
      setFields(parsed.map(f => ({
        ...f,
        services: { ...f.services, taxCategory: f.services.taxCategory || 'standard' }
      })))
    }
    if (savedMeta) {
      const m = JSON.parse(savedMeta)
      if (m.direction) setDirection(m.direction)
      if (m.invoiceDate) setInvoiceDate(m.invoiceDate)
      if (m.counterpartyName) setCounterpartyName(m.counterpartyName)
      if (m.counterpartyTin) setCounterpartyTin(m.counterpartyTin)
      if (m.supplierInvoiceNumber) setSupplierInvoiceNumber(m.supplierInvoiceNumber)
      if (m.currency) setCurrency(m.currency)
      if (m.purchaseType) setPurchaseType(m.purchaseType)
      if (typeof m.reverseCharge === 'boolean') setReverseCharge(m.reverseCharge)
      if (typeof m.supplierCountry === 'string') setSupplierCountry(m.supplierCountry)
      if (typeof m.customsVat === 'string') setCustomsVat(m.customsVat)
    }
  },[])

  // Function to save data to localStorage
  const handleSaveData = () => {
    localStorage.setItem('fields', JSON.stringify(fields));
    localStorage.setItem('invoiceMeta', JSON.stringify({
      direction, invoiceDate, counterpartyName, counterpartyTin,
      supplierInvoiceNumber, currency, purchaseType, reverseCharge,
      supplierCountry, customsVat
    }));
    setIsSaved(true); // Mark as saved
  };

  // Function to remove a set of inputs
  const handleRemoveInput = (id: number) => {
    const updatedInputs = fields.filter((input) => input.id !== id);
    setFields(updatedInputs);
  };

  // value can be a string (text fields) or a number (NumericInput)
  const handleInputChange = (id: number, field: string, value: string | number) => {
    setFields((prevInputs) =>
      prevInputs.map((fields) =>
        fields.id === id
          ? {
              ...fields,
              services: {
                ...fields.services,
                [field]: field === 'field3' || field === 'field4' ? Number(value) || 0 : value,
              },
            }
          : fields
      )
    );
    setIsSaved(false)
  }

  // Fetch the BWP rate whenever a foreign currency is picked
  useEffect(() => {
    if (currency === 'BWP') {
      setExchangeRate(1)
      setRateSource('none')
      return
    }
    let cancelled = false
    const loadRate = async () => {
      setRateLoading(true)
      try {
        const res = await fetch(`${API_BASE}/rate/${currency}`, { credentials: 'include', headers: authHeaders() })
        const data = await res.json()
        if (!res.ok) throw new Error(data.message || 'Rate lookup failed')
        if (!cancelled) {
          setExchangeRate(data.rate)
          setRateSource('api')
        }
      } catch (error) {
        console.log(error)
        if (!cancelled) {
          toast.error(`Could not fetch the ${currency} rate. Enter it manually.`)
          setExchangeRate(0)
          setRateSource('manual')
        }
      } finally {
        if (!cancelled) setRateLoading(false)
      }
    }
    loadRate()
    return () => { cancelled = true }
  }, [currency])

  // Totals preview – the server recalculates the same way
  const totals = useMemo(() => {
    const rate = currency === 'BWP' ? 1 : exchangeRate
    let standard = 0, zero = 0, exempt = 0, vatSum = 0, foreign = 0
    fields.forEach(({ services: s }) => {
      foreign += s.field3 * s.field4
      const net = round2(s.field3 * s.field4 * rate)
      if (s.taxCategory === 'standard') {
        standard += net
        vatSum += round2(net * VAT_RATE)
      } else if (s.taxCategory === 'zero') {
        zero += net
      } else {
        exempt += net
      }
    })
    const subtotal = round2(standard + zero + exempt)
    // Imported goods: the VAT actually paid at customs replaces the 14% estimate
    const vat = isReverse ? 0 : customsEntered ? round2(Number(customsText)) : round2(vatSum)
    return {
      standard: round2(standard),
      zero: round2(zero),
      exempt: round2(exempt),
      foreign: round2(foreign),
      subtotal,
      vat,
      reverseVat: isReverse ? round2(vatSum) : 0,
      total: round2(subtotal + vat),
    }
  }, [fields, currency, exchangeRate, isReverse, customsEntered, customsText])

  const lineVatPreview = (s: invoiceFields['services']) => {
    if (s.taxCategory !== 'standard') return '0.00'
    const rate = currency === 'BWP' ? 1 : exchangeRate
    return round2(round2(s.field3 * s.field4 * rate) * VAT_RATE).toFixed(2)
  }

  const submitData=async()=>{
    if(fields.length===0){
      toast.error("You can not submit an invoice without entries.")
      return
    }
    if(isInput && (!counterpartyName.trim() || !counterpartyTin.trim())){
      toast.error("Supplier name and supplier TIN are required for input invoices.")
      return
    }
    if(currency !== 'BWP' && !(exchangeRate > 0)){
      toast.error("Enter a valid exchange rate.")
      return
    }
    if(customsApplies && customsText !== '' && !customsValid){
      toast.error("VAT paid at customs must be an amount such as 1750.00, or left empty.")
      return
    }
    if(customsEntered && Number(customsText) > 0 && totals.standard <= 0){
      toast.error("VAT paid at customs needs at least one standard-rated entry.")
      return
    }
    try {
      const payload = {
          direction,
          date: invoiceDate,
          counterpartyName: counterpartyName.trim(),
          counterpartyTin: counterpartyTin.trim(),
          supplierInvoiceNumber: isInput ? supplierInvoiceNumber.trim() : '',
          currency,
          exchangeRate: currency === 'BWP' ? 1 : exchangeRate,
          rateSource,
          purchaseType: isInput ? purchaseType : 'local',
          reverseCharge: isReverse,
          supplierCountry: isImported ? supplierCountry.trim() : '',
          customsVat: customsEntered ? Number(customsText) : undefined,
          fields: fields.map((input) => input.services),
      };

      const response = await fetch(`${API_BASE}/invoice`, {
          method: "POST",
          credentials: "include",
          mode: "cors",
          headers: {
              "Content-Type": "application/json",
              "Accept": "application/json",
              ...authHeaders(),
          },
          body: JSON.stringify(payload),
      });

      const load = await response.json();
      console.log(load);

      if(!response.ok){
        toast.error(load.message || "Could not save the invoice")
        return
      }

      toast.success(isInput ? "Purchase invoice captured" : "Invoice is being prepared, wait to send");
      setFields([])
      setCounterpartyName('')
      setCounterpartyTin('')
      setSupplierInvoiceNumber('')
      setReverseCharge(false)
      setSupplierCountry('')
      setCustomsVat('')
      localStorage.removeItem('fields');
      localStorage.removeItem('invoiceMeta');
      localStorage.removeItem('addition');

            navigate(`/invoice-template?id=${load._id}`)
  } catch (error) {
      console.log(error);
      toast.error("Network error, please try again")
  }
   }

  return (
    <div className={styles.quote}>
             <div className={styles.quotation}>
              <div className={styles.quoteTitle}>
                   <div></div>
                   <h4 className={styles.header}>{isInput ? 'Capture Purchase' : 'Prepare Tax Invoice'}</h4>
                   <button
        onClick={handleSaveData}
        className={`${styles.saveButton} ${isSaved ? styles.active : styles.inactive}`}
      >
        {isSaved ? 'Saved!' : 'Save '}
      </button>
              </div>

              {/* Output / Input toggle */}
              <div className={styles.toggleBar}>
                <button
                  type="button"
                  className={`${styles.toggleBtn} ${!isInput ? styles.toggleActive : ''}`}
                  onClick={() => setDirection('output')}
                >Output (Sales)</button>
                <button
                  type="button"
                  className={`${styles.toggleBtn} ${isInput ? styles.toggleActive : ''}`}
                  onClick={() => setDirection('input')}
                >Input (Purchases)</button>
              </div>

              {/* Tax invoice header */}
              <div className={styles.metaGrid}>
                <label className={styles.metaField}>
                  <span>Invoice date</span>
                  <input type="date" value={invoiceDate} onChange={(e) => setInvoiceDate(e.target.value)} />
                </label>

                {isInput && (
                  <label className={styles.metaField}>
                    <span>Supplier invoice no.</span>
                    <input type="text" value={supplierInvoiceNumber}
                      onChange={(e) => setSupplierInvoiceNumber(e.target.value)}
                      placeholder="As shown on supplier's invoice" />
                  </label>
                )}

                <label className={styles.metaField}>
                  <span>{partyLabel} name</span>
                  <input type="text" value={counterpartyName}
                    onChange={(e) => setCounterpartyName(e.target.value)}
                    placeholder={`${partyLabel} name`} />
                </label>

                <label className={styles.metaField}>
                  <span>{partyLabel} TIN</span>
                  <input type="text" value={counterpartyTin}
                    onChange={(e) => setCounterpartyTin(e.target.value)}
                    placeholder={`${partyLabel} TIN`} />
                </label>

                <label className={styles.metaField}>
                  <span>Currency</span>
                  <select value={currency} onChange={(e) => setCurrency(e.target.value)}>
                    {CURRENCIES.map(c => <option key={c} value={c}>{c}</option>)}
                  </select>
                </label>

                {currency !== 'BWP' && (
                  <div className={styles.metaField}>
                    <span>Rate (BWP per 1 {currency})</span>
                    <NumericInput
                      value={exchangeRate}
                      onValueChange={(v) => { setExchangeRate(Number(v) || 0); setRateSource('manual') }}
                      placeholder='exchange rate'
                    />
                    <small className={styles.rateNote}>
                      {rateLoading ? 'Fetching rate…' : rateSource === 'api' ? 'Market rate (editable)' : 'Manual rate'}
                    </small>
                  </div>
                )}

                {isInput && (
                  <label className={styles.metaField}>
                    <span>Purchase type</span>
                    <select value={purchaseType}
                      onChange={(e) => {
                        const v = e.target.value as 'local' | 'imported'
                        setPurchaseType(v)
                        if (v === 'local') setReverseCharge(false)
                      }}>
                      <option value="local">Local purchase / expense</option>
                      <option value="imported">Imported</option>
                    </select>
                  </label>
                )}

                {isImported && (
                  <label className={`${styles.metaField} ${styles.checkRow}`}>
                    <input type="checkbox" checked={reverseCharge}
                      onChange={(e) => setReverseCharge(e.target.checked)} />
                    <span>Reverse charge applies (self-account for VAT)</span>
                  </label>
                )}

                {isImported && (
                  <label className={styles.metaField}>
                    <span>Supplier country</span>
                    <input type="text" value={supplierCountry}
                      maxLength={80}
                      onChange={(e) => setSupplierCountry(e.target.value)}
                      placeholder="e.g. South Africa" />
                  </label>
                )}

                {customsApplies && (
                  <label className={styles.metaField}>
                    <span>VAT paid at customs (BWP)</span>
                    <input type="text" inputMode="decimal" value={customsVat}
                      onChange={(e) => setCustomsVat(e.target.value.replace(/[^0-9.]/g, ''))}
                      placeholder="From the customs paperwork" />
                    <small className={styles.rateNote}>
                      {customsText === ''
                        ? 'Leave empty to use the 14% estimate'
                        : customsValid
                        ? 'Used instead of the 14% estimate'
                        : 'Enter an amount such as 1750.00'}
                    </small>
                  </label>
                )}
              </div>
             
                 <div className={styles.quoteContent}>
                      <div className={styles.headers}>
                              <h4>Service/Product</h4>
                              <h4>Description</h4>
                              <h4>Quantity</h4>
                              <h4>Price{currency !== 'BWP' ? ` (${currency})` : ''}</h4>
                      </div>
                      {fields.map((input)=>(
                    <div key={input.id} className={styles.flexInvoice}>
                        <input type="text" 
                          value={input.services.field1}
                          onChange={(e) => handleInputChange(input.id, 'field1', e.target.value)}
                        placeholder='services/products'/>
                         <textarea name="" id="" 
                           value={input.services.field2}
                           onChange={(e) => handleInputChange(input.id, 'field2', e.target.value)}
                         placeholder='description'>


                         </textarea>
                         <NumericInput
                          value={input.services.field3}
                          onValueChange={(v) => handleInputChange(input.id, 'field3', v)}
                         
                         placeholder='quantity'/>
                         <NumericInput
                          value={input.services.field4}
                          onValueChange={(v) => handleInputChange(input.id, 'field4', v)}
                          placeholder='price of service'/>
                          <IconContext.Provider value={{className:styles.delete}}>
                          <FaTrash color="red" onClick={() => handleRemoveInput(input.id)} />

                          </IconContext.Provider>

                        <div className={styles.lineMeta}>
                          <select
                            value={input.services.taxCategory}
                            onChange={(e) => handleInputChange(input.id, 'taxCategory', e.target.value)}
                          >
                            <option value="standard">Standard-rated (14%)</option>
                            <option value="zero">Zero-rated (0%)</option>
                            <option value="exempt">Exempt</option>
                          </select>
                          <span className={styles.lineVat}>VAT BWP {lineVatPreview(input.services)}</span>
                        </div>
                        
                    </div>
                   ))}
                 </div>
                 <div className={styles.balanceArea}>
                                    {currency !== 'BWP' && (
                                      <div className={styles.subtotal}>
                                        <h4>Invoice total ({currency}):</h4>
                                        <h4>{totals.foreign.toFixed(2)}</h4>
                                      </div>
                                    )}
                                    <div className={styles.subtotal}>
                                      <h4>Standard-rated BWP:</h4>
                                      <h4>{totals.standard.toFixed(2)}</h4>
                                    </div>
                                    <div className={styles.subtotal}>
                                      <h4>Zero-rated BWP:</h4>
                                      <h4>{totals.zero.toFixed(2)}</h4>
                                    </div>
                                    <div className={styles.subtotal}>
                                      <h4>Exempt BWP:</h4>
                                      <h4>{totals.exempt.toFixed(2)}</h4>
                                    </div>
                                    <div className={styles.subtotal}>
                                      <h4>{isInput ? 'Total purchases BWP:' : 'Total supplied BWP:'}</h4>
                                      <h4>{totals.subtotal.toFixed(2)}</h4>
                                    </div>
                                    <div className={styles.vat}>
                                      <h4>{customsEntered ? 'VAT paid at customs BWP:' : 'VAT(14%) BWP:'}</h4>
                                      <h4>{totals.vat.toFixed(2)}</h4>
                                    </div>
                                    {isReverse && (
                                      <div className={styles.vat}>
                                        <h4>Reverse-charge VAT BWP:</h4>
                                        <h4>{totals.reverseVat.toFixed(2)}</h4>
                                      </div>
                                    )}
                                    <div className={styles.total}>
                                      <h4>Total BWP:</h4>
                                      <h4 className={styles.bold}>{totals.total.toFixed(2)}</h4>
                                    </div>
                                  </div>
                 <div className={styles.buttons}>
                  <button className={styles.print} onClick={submitData}><FaFilePdf/> {isInput ? 'Capture' : 'Compose'}</button>
                                    <Link to="/invoice-template"> <button className={styles.recent}>Recent</button></Link>
                           {!isInput && (
                             <button className={styles.receivers} onClick={handleReceiverFormSubmit}>Invoice To</button>
                           )}
                            {!isInput && showReceiverForm?<ReceiverForm   onClose={() => setShowReceiverForm(false)} submitUrl={`${API_BASE}/receiver`}/>:null}
                  <button className={styles.add} onClick={handleInputs}><FaPlus/> Add Cell</button>
                 </div>

             </div>
    
    </div>
  )
}

export default Invoice