const express=require("express")
const {invoice, getAllInvoices, getInvoice,markAsPaid,deleteInvoice, getAgingReport,getExchangeRate}=require("../controllers/invoice")
const { getVatFeed, getVatFeedInternal } = require("../controllers/vatFeed")
const { protect } = require('../../Shared/protect'); // Correct path to Backend service
const router=express.Router()
router.post("/invoice",protect,invoice)
router.get("/get-invoices",protect,getAllInvoices)
router.get("/recent-invoice",protect,getInvoice)
router.get("/aging-report",protect,getAgingReport);
router.get('/rate/:currency', protect, getExchangeRate);
router.patch("/invoices/:id/pay",protect,markAsPaid);
router.delete("/invoices/:id", protect, deleteInvoice);

// VAT feed: normalized invoices/purchases for a date window
router.get("/vat-feed", protect, getVatFeed);                 // logged-in user (JWT)
router.get("/internal/vat-feed", getVatFeedInternal);         // service-to-service (x-internal-key header)
module.exports=router