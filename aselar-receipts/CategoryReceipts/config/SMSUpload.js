const path = require('path');
const dotenv = require('dotenv');
// const { Resend } = require('resend'); // replaced by Mailtrap HTTP API (see sendEmail below)
dotenv.config({ path: path.resolve(__dirname, '../.env') });
const nodemailer = require('nodemailer');
//const Brevo = require('@getbrevo/brevo');
const SibApiV3Sdk = require('sib-api-v3-sdk');
const twilio = require('twilio');
const { PDFServiceJsPDF } = require('./pdfService');
const { getSMSSender } = require('../utils/senderSelection');
// Initialize Twilio
const twilioClient = twilio(
  process.env.TWILIO_ACCOUNT_SID,
  process.env.TWILIO_AUTH_TOKEN
);

// Initialize PDF service
const pdfService = new PDFServiceJsPDF();

// NEW (policy): sanitise the refund / liability clause that arrives from the client
const CLAUSE_MAX_LENGTH = 1000;
const cleanClause = (value) =>
  typeof value === 'string' ? value.trim().slice(0, CLAUSE_MAX_LENGTH) : '';

// NEW (policy): escape user-typed text before placing it inside HTML (email body)
const escapeHtml = (str) =>
  String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
const MASK_ID_ON_SENT_COPIES = true; // true sends only the last 4 characters

const customerLines = (c) => {
  const text = (v, max) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
  const name = text(c?.name, 100);
  const phone = text(c?.phone, 30);
  let id = text(c?.idNumber, 40);
  if (id && MASK_ID_ON_SENT_COPIES) id = `****${id.slice(-4)}`;
  return [name && `Customer: ${name}`, id && `ID/Passport: ${id}`, phone && `Phone: ${phone}`].filter(Boolean);
};
// SMS receipt endpoint (generates PDF, uploads, sends SMS with details and link)
const SMSUpload = async (req, res) => {
  try {
    const {
      phoneNumber,
      receiptsNumber,
      customer,
      countryCode, // ← added
      items = [],
      vat,
      cashPaid,
      total,
      change,
      htmlContent,
      discount,
      subtotal,  // ← ADD
      createdAt,  // ← ADD
      companyInfo,  // ← ADD
      sellerName,   // NEW (policy): was missing, so the PDF never got the seller name here either
      policyClause,
      vatEnabled   // NEW  // NEW (policy)
    } = req.body;
    
    const authenticatedUser = req.user;
    
    if (!authenticatedUser || !authenticatedUser.id) {
      return res.status(401).json({
        success: false,
        error: 'User not authenticated'
      });
    }
    
    if (!phoneNumber || !receiptsNumber) {
      return res.status(400).json({
        success: false,
        error: 'Missing required fields: phoneNumber or receiptsNumber.'
      });
    }

    if (!Array.isArray(items)) {
      return res.status(400).json({
        success: false,
        error: 'Items must be an array'
      });
    }

    const receiptsData = {
      receiptsNumber,
      items,
      vat,
      countryCode, // ← added
      total,
      subtotal,  // ← ADD
      cashPaid,
      discount,
      htmlContent,
      customerLines: customerLines(customer),
      createdAt,  // ← ADD (for date)
      companyInfo,  // ← ADD (for header)
      change,
      sellerName,
      vatEnabled: vatEnabled !== false,   // NEW                            // NEW (policy)
      policyClause: cleanClause(policyClause), // NEW (policy)
      vatEnabled,   // NEW (policy)
      companyInfo: {
        name: companyInfo?.nameOfBusiness || '',
        address: `${companyInfo?.place || ''}\n${companyInfo?.businessNature || ''}`,
        phone: companyInfo?.businessPhone || '',
        email: companyInfo?.emailBusiness || '',
        profilePicture: companyInfo?.profilePicture || ''   // ← NEW
      },
    };

    console.log('Generating PDF for receipt:', phoneNumber);
    console.log('Incoming req.body.items:', JSON.stringify(items, null, 2));
console.log('Items type:', typeof items, 'Is array?', Array.isArray(items), 'Length:', items?.length || 0);

    const pdfBuffer = await pdfService.generatePDFFromHTML(htmlContent, receiptsData);
    const filename = pdfService.generateFilename(receiptsNumber);

    console.log('Uploading PDF to Firebase...');
    
    const uploadResult = await pdfService.uploadToFirebase(pdfBuffer, filename, {
      receiptsNumber,
      customerPhone: phoneNumber,
      createdBy: authenticatedUser.id,
      createdByEmail: authenticatedUser.email || null,
      createdAt: new Date().toISOString(),
      totalAmount: total
    });

    const uploadResultWithQR = await pdfService.generateQRForUpload(uploadResult);

    console.log('PDF uploaded:', uploadResultWithQR.publicUrl);

    // SMS template: Items bought (count), total, amount paid, change, and PDF link
    // ... (rest of function unchanged)

// Helper to format items for SMS (keeps it under ~100 chars total for items)
const formatItemsForSMS = (items) => {
  if (!Array.isArray(items) || items.length === 0) return 'No items';
  
  return items.slice(0, 5).map(item => {  // Limit to first 5 to avoid overflow
    let itemStr = `${item.name.slice(0, 15)}${item.name.length > 15 ? '...' : ''}`.trim() + ` x${item.quantity}`;  // ← Changed to let; fixed ellipsis logic
    if (item.price > 0) itemStr += ` @BWP${item.price.toFixed(2)}`;  // No more reassignment error
    return `  • ${itemStr}`;
  }).join('\n') + (items.length > 5 ? '\n  • ... + more' : '');
};

// SMS template: Now includes formatted items list
const itemsFormatted = formatItemsForSMS(items);
const smsMessage = `Hello! Receipt #${receiptsNumber} ready.
${receiptsData.customerLines.join('\n')}

 Items:
${itemsFormatted}

 Total: BWP ${total.toFixed(2)}
 Paid: BWP ${cashPaid.toFixed(2)}
Change: BWP ${change.toFixed(2)}

 Download: ${uploadResultWithQR.publicUrl}

Thanks!`.trim();

console.log('SMS body preview:', smsMessage);  // For debugging
console.log('SMS char count:', smsMessage.length);  // Quick check: <160 idealfor single msg  // Add this for debugging

// ... (Twilio send and response unchanged)

    console.log(`Sending SMS to: ${phoneNumber} (initiated by user: ${authenticatedUser.id})`);

    const smsResult = await twilioClient.messages.create({
      body: smsMessage,
      from: getSMSSender(countryCode),
      to: phoneNumber
    });

    console.log('SMS sent:', smsResult.sid);

    res.json({
      success: true,
      message: 'SMS sent successfully with PDF download link',
      data: {
        smsId: smsResult.sid,
        downloadUrl: uploadResultWithQR.publicUrl,
        qrCodeBase64: uploadResultWithQR.qrCodeBase64,
        filename,
        phoneNumber
      },
      sentBy: {
        userId: authenticatedUser.id,
        email: authenticatedUser.email || null
      },
      timestamp: new Date().toISOString()
    });

  } catch (error) {
    console.error('Error in SMS receipt endpoint:', error);
    const userId = req.user?.id || 'unknown';
    console.error(`SMS upload failed for user ${userId}:`, error.message);
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to process receipt SMS'
    });
  }
};

// QR code generation endpoint for receipts (no SMS, just PDF + upload + QR)
const generateQR = async (req, res) => {
  try {
    const {
      receiptsNumber,
      items,
      customer,
      vat,
      total,
      subtotal,  // ← ADD
      cashPaid,
      discount,
      htmlContent,
      createdAt,  // ← ADD (for date)
      companyInfo,  // ← ADD (for header)
      change,
      sellerName,   // NEW (policy)
      policyClause,  // NEW (policy)
      vatEnabled    // NEW (policy)
    } = req.body;
    
    const authenticatedUser = req.user;
    
    if (!authenticatedUser || !authenticatedUser.id) {
      return res.status(401).json({
        success: false,
        error: 'User not authenticated'
      });
    }
    
    if (!receiptsNumber) {
      return res.status(400).json({
        success: false,
        error: 'Missing required field: receiptsNumber'
      });
    }

    if (!Array.isArray(items)) {
      return res.status(400).json({
        success: false,
        error: 'Items must be an array'
      });
    }

    console.log('Incoming req.body.items for QR:', JSON.stringify(items, null, 2));  // ← Add this for debug
    console.log('Items type:', typeof items, 'Is array?', Array.isArray(items), 'Length:', items?.length || 0);

    const receiptsData = {
      receiptsNumber,
      items,
      vat,
      total,
      subtotal,  // ← ADD
      cashPaid,
      discount,
      htmlContent,
      createdAt,  // ← ADD (for date)
      companyInfo,  // ← ADD (for header)
      change,
      sellerName,     
      customerLines: customerLines(customer),
      vatEnabled: vatEnabled !== false,   // NEW                           // NEW (policy)
      policyClause: cleanClause(policyClause), // NEW (policy)
      vatEnabled,   // NEW (policy)
      companyInfo: {
        name: companyInfo?.nameOfBusiness || '',
        address: `${companyInfo?.place || ''}\n${companyInfo?.businessNature || ''}`,
        phone: companyInfo?.businessPhone || '',
        email: companyInfo?.emailBusiness || '',
        profilePicture: companyInfo?.profilePicture || ''   // ← NEW
      },
    };

    console.log("Generating PDF for receipt");

    const pdfBuffer = await pdfService.generatePDFFromHTML(htmlContent, receiptsData);
    const filename = pdfService.generateFilename(receiptsNumber);

    console.log('Uploading PDF to Firebase...');
    
    const uploadResult = await pdfService.uploadToFirebase(pdfBuffer, filename, {
      receiptsNumber,
      createdBy: authenticatedUser.id,
      createdByEmail: authenticatedUser.email || null,
      createdAt: new Date().toISOString(),
      totalAmount: total
    });

    const uploadResultWithQR = await pdfService.generateQRForUpload(uploadResult);

    console.log('PDF uploaded with QR:', uploadResultWithQR.publicUrl);

    res.json({
      success: true,
      message: 'QR code generated successfully',
      data: {
        downloadUrl: uploadResultWithQR.publicUrl,
        qrCodeBase64: uploadResultWithQR.qrCodeBase64,
        filename,
        receiptsNumber
      },
      createdBy: {
        userId: authenticatedUser.id,
        email: authenticatedUser.email || null
      },
      timestamp: new Date().toISOString()
    });

  } catch (error) {
    console.error('Error in QR generation endpoint:', error);
    const userId = req.user?.id || 'unknown';
    console.error(`QR generation failed for user ${userId}:`, error.message);
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to generate QR code'
    });
  }
};

// Mailtrap HTTP API (no SMTP, so it works on Render; no extra packages needed)
const sendEmail = async ({ to, cc, replyTo, subject, html, attachments }) => {
  const payload = {
    from: {
      email: process.env.EMAIL_FROM_ADDRESS,
      name: process.env.EMAIL_FROM_NAME || 'Aselar'
    },
    to: [{ email: to }],
    subject,
    html,
    category: 'Receipt'
  };

  if (cc) payload.cc = [{ email: cc }];
  if (replyTo) payload.reply_to = { email: replyTo };

  if (attachments?.length) {
    payload.attachments = attachments.map(a => ({
      filename: a.filename,
      content: Buffer.isBuffer(a.content)
        ? a.content.toString('base64')
        : a.content,
      type: a.contentType || 'application/pdf',
      disposition: 'attachment'
    }));
  }

  try {
    const response = await fetch('https://send.api.mailtrap.io/api/send', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.MAILTRAP_API_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });

    let result = {};
    try {
      result = await response.json();
    } catch (parseError) {
      result = {};
    }

    if (!response.ok) {
      console.error('Mailtrap send failed:', response.status, result);
      throw new Error(result?.errors?.join(', ') || 'Failed to send email');
    }

    return result;
  } catch (error) {
    console.error('sendEmail error:', error.message);
    throw error;
  }
};

// ====================== EMAIL UPLOAD (New) ======================
const EmailUpload = async (req, res) => {
  try {
    const {
      email,
      receiptsNumber,
      items = [],
      vat,
      customer,
      cashPaid,
      total,
      change,
      discount,
      subtotal,
      createdAt,
      htmlContent,
      companyInfo,
      sellerName,   // NEW (policy)
      policyClause ,
      vatEnabled    // NEW (policy)
    } = req.body;

    const authenticatedUser = req.user;

    if (!authenticatedUser || !authenticatedUser.id) {
      return res.status(401).json({ success: false, error: 'User not authenticated' });
    }

    if (!email || !receiptsNumber) {
      return res.status(400).json({ success: false, error: 'Missing required fields: email or receiptsNumber.' });
    }

    if (!Array.isArray(items)) {
      return res.status(400).json({ success: false, error: 'Items must be an array' });
    }

    // NEW (policy): cleaned once, reused for the PDF and the email body
    const safeClause = cleanClause(policyClause);

    // Prepare data for PDF
    const receiptsData = {
      receiptsNumber,
      items,
      vat,
      total,
      subtotal,
      cashPaid,
      discount,
      htmlContent,
      createdAt,
      customerLines: customerLines(customer),
      companyInfo,
      change,
      sellerName, 
      vatEnabled: vatEnabled !== false,   // NEW               // NEW (policy)
      policyClause: safeClause,  // NEW (policy)
      vatEnabled,                // NEW (policy)
      companyInfo: {
        name: companyInfo?.nameOfBusiness || '',
        address: `${companyInfo?.place || ''}\n${companyInfo?.businessNature || ''}`,
        phone: companyInfo?.businessPhone || '',
        email: companyInfo?.emailBusiness || '',
        profilePicture: companyInfo?.profilePicture || ''   // ← NEW
      },
    };

    console.log('Generating PDF for email receipt:', receiptsNumber);

    const pdfBuffer = await pdfService.generatePDFFromHTML(htmlContent, receiptsData);
    const filename = pdfService.generateFilename(receiptsNumber);

    const uploadResult = await pdfService.uploadToFirebase(pdfBuffer, filename, {
      receiptsNumber,
      customerEmail: email,
      createdBy: authenticatedUser.id,
      createdByEmail: authenticatedUser.email || null,
      createdAt: new Date().toISOString(),
      totalAmount: total
    });

    const uploadResultWithQR = await pdfService.generateQRForUpload(uploadResult);

    // Format items for email
    const formatItemsForEmail = (items) => {
      if (!Array.isArray(items) || items.length === 0) return 'No items';
      return items.slice(0, 8).map(item => {
        let itemStr = `${(item.name || '').slice(0, 25)}${(item.name || '').length > 25 ? '...' : ''}`.trim();
        itemStr += ` x${item.quantity}`;
        if (item.price > 0) itemStr += ` @BWP${item.price.toFixed(2)}`;
        return `• ${itemStr}`;
      }).join('\n') + (items.length > 8 ? '\n• ... + more items' : '');
    };

    const itemsFormatted = formatItemsForEmail(items);

    const emailBody = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
        <h2 style="color: #1e3a8a;">Receipt #${receiptsNumber}</h2>
        <p>Hello,</p>
        <p>${receiptsData.customerLines.map(escapeHtml).join('<br>')}</p>
        <p>Thank you for your purchase. Here is your receipt:</p>
        
        <strong>Items:</strong><br>
        <pre style="background:#f8f9fa; padding:12px; border-radius:6px;">${itemsFormatted}</pre><br>
        
        Subtotal: <strong>BWP ${subtotal?.toFixed(2) || '0.00'}</strong><br>
        ${discount && discount > 0 ? `Discount: <strong>-BWP ${discount.toFixed(2)}</strong><br>` : ''}
        VAT:${vatEnabled !== false ? `VAT: <strong>BWP ${vat?.toFixed(2) || '0.00'}</strong><br>` : ''}
        <h3>Grand Total: BWP ${total.toFixed(2)}</h3>
        Paid: BWP ${cashPaid.toFixed(2)}<br>
        Change: BWP ${change.toFixed(2)}<br><br>
        
        <p>
          <a href="${uploadResultWithQR.publicUrl}" 
             style="background:#1e3a8a; color:white; padding:14px 24px; text-decoration:none; border-radius:6px; font-weight:bold;">
            📄 Download Full PDF Receipt
          </a>
        </p>

        ${safeClause ? `
        <div style="margin-top:20px; padding-top:12px; border-top:1px dashed #999; text-align:center;">
          <p style="font-weight:bold; font-size:13px; margin:0 0 6px;">Refund &amp; Returns Policy</p>
          <p style="font-size:12px; color:#555; margin:0; white-space:pre-wrap;">${escapeHtml(safeClause)}</p>
        </div>` : ''}
        
        <p>Thank you for your business!</p>
        <p><strong>${companyInfo?.nameOfBusiness || 'Your Business'}</strong></p>
      </div>
    `;

    await sendEmail({
      to: email,                                // ← customer's email (required)
      subject: `Receipt #${receiptsNumber} - ${companyInfo?.nameOfBusiness || 'Your Business'}`,
      html: emailBody,
      attachments: [{
        filename: filename,
        content: pdfBuffer,
        contentType: 'application/pdf'
      }]
    });

    console.log(`✅ Email sent to ${email} `);

    res.json({
      success: true,
      message: 'Receipt sent successfully via Email with PDF attachment',
      data: {
        downloadUrl: uploadResultWithQR.publicUrl,
        filename,
        emailAddress: email
      },
      sentBy: {
        userId: authenticatedUser.id,
        email: authenticatedUser.email || null
      },
      timestamp: new Date().toISOString()
    });

  } catch (error) {
    console.error('Error in EmailUpload:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to send email receipt'
    });
  }
};
module.exports = { SMSUpload, generateQR, EmailUpload };