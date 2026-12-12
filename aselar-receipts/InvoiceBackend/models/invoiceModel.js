const { mongoose } = require("../../Shared/config");
const crypto = require('crypto');

const invoiceSchema = mongoose.Schema({
    fields: [  // field1 = name, field2 = description, field3 = qty, field4 = unit price (in invoice currency)
        {
            field1: { type: String, required: true },
            field2: { type: String, required: true },
            field3: { type: Number, required: true },
            field4: { type: Number, required: true },
            // NEW: VAT treatment per line
            taxCategory: { type: String, enum: ['standard', 'zero', 'exempt'], default: 'standard' },
            // NEW: computed on the server, in BWP
            lineNet: { type: Number, default: 0 },
            lineVat: { type: Number, default: 0 },
        }
    ],
    invoiceNumber: {
        type: String,
        unique: true,
        required: false, // Pre-hook sets it
    },

    // NEW: output = sales/tax invoice issued, input = purchase/expense captured
    direction: { type: String, enum: ['output', 'input'], default: 'output' },

    // NEW: counterparty snapshot (customer on output, supplier on input)
    counterpartyName: { type: String, required: false, trim: true },
    counterpartyTin: { type: String, required: false, trim: true },
    supplierInvoiceNumber: { type: String, required: false, trim: true }, // input only
    // NEW: the owner's own details as they were when the invoice was created
    businessName: { type: String, required: false, trim: true },
    businessTin: { type: String, required: false, trim: true },
    businessVatNumber: { type: String, required: false, trim: true },
    // NEW: currency handling. Stored amounts (addition/vat/totalSum etc.) are always BWP
    currency: { type: String, default: 'BWP', uppercase: true },
    exchangeRate: { type: Number, default: 1 }, // BWP per 1 unit of `currency`
    rateSource: { type: String, enum: ['none', 'api', 'manual'], default: 'none' },
    foreignSubtotal: { type: Number, default: 0 }, // net total in invoice currency

    // NEW: input-only treatment
    purchaseType: { type: String, enum: ['local', 'imported'], default: 'local' },
    reverseCharge: { type: Boolean, default: false },
    reverseChargeVat: { type: Number, default: 0 }, // self-assessed VAT (BWP)
    // NEW: imported purchases only
    supplierCountry: { type: String, required: false, trim: true }, // where the supplier is based
    customsVat: { type: Number, default: null }, // VAT actually paid at customs (BWP), imported goods only; null = not entered
    // NEW: numeric BWP breakdown for returns / Excel
    standardRatedAmount: { type: Number, default: 0 },
    zeroRatedAmount: { type: Number, default: 0 },
    exemptAmount: { type: Number, default: 0 },

    // Optional for aging – won't block creates
    customerName: { type: String, required: false }, // From Receivers form
    date: {  // Invoice date
        type: Date,
        default: Date.now,
    },
    dueDate: { type: Date, required: false },
    status: { type: String, enum: ['pending', 'paid', 'overdue'], required: false, default: 'pending' },
    paidDate: { type: Date, required: false },
    addition: { type: String, required: true },  // subtotal excl. VAT (BWP)
    vat: { type: String, required: true },       // VAT charged (BWP)
    totalSum: { type: String, required: true },  // amount payable/receivable (BWP)
    user: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true
    },
    receiver: {  // Optional ref to receivers model – no impact on creates
        type: mongoose.Schema.Types.ObjectId,
        ref: 'receivers',
        required: false
    },
}, {
    timestamps: true,
});

// Pre-save hook
invoiceSchema.pre('save', async function(next) {
    if (this.isNew && !this.invoiceNumber) {
        console.log('🔄 Generating invoice number...');

        const prefix = this.direction === 'input' ? 'PUR' : 'INV';
        let isUnique = false;
        let attempts = 0;
        const maxAttempts = 10;

        while (!isUnique && attempts < maxAttempts) {
            const invoiceNumber = `${prefix}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
            console.log(`🎲 Attempt ${attempts + 1}: Generated ${invoiceNumber}`);

            const existingInvoice = await this.constructor.findOne({ invoiceNumber });

            if (!existingInvoice) {
                this.invoiceNumber = invoiceNumber;
                isUnique = true;
                console.log(`✅ Invoice number set: ${invoiceNumber}`);
            } else {
                console.log(`🔄 ${invoiceNumber} already exists, retrying...`);
            }

            attempts++;
        }

        if (!isUnique) {
            console.error('❌ Failed to generate unique invoice number after 10 attempts');
            return next(new Error('Failed to generate unique invoice number'));
        }
    }

    // Auto-set dueDate if new and not provided (30 days from date)
    if (this.isNew && !this.dueDate) {
        this.dueDate = new Date(this.date.getTime() + 30 * 24 * 60 * 60 * 1000);
        console.log(`📅 Auto-set dueDate: ${this.dueDate.toISOString().split('T')[0]}`);
    }

    if (!this.invoiceNumber) {
        return next(new Error('Invoice number is required'));
    }

    next();
});

// Indexes
invoiceSchema.index({ customerName: 1, status: 1 }); // For aging
invoiceSchema.index({ dueDate: 1, status: 1 });
invoiceSchema.index({ user: 1, direction: 1, date: 1 }); // NEW: returns by period

const Invoice = mongoose.model("invoice", invoiceSchema);
module.exports = Invoice;