// Taxation/services/invoiceFeedClient.js
// Talks to the Invoice service (port 5004) to fetch the invoices and purchases for a period.
// No database access here: it only converts dates, calls the feed and checks the answer.

const { ServiceError } = require("./periodService");

const HALF_DAY_MS = 12 * 60 * 60 * 1000;
const TIMEOUT_MS = 20 * 1000;

const ymd = (d) => d.toISOString().slice(0, 10);

// Periods start at local midnight and end at the last millisecond of the last local day
// (see periodService). Moving the start forward 12h and the end back 12h lands both inside
// the correct calendar day for any time zone between UTC-12 and UTC+12, so no offset table
// is needed here. Returns the inclusive YYYY-MM-DD range the feed expects.
function periodToFeedRange(period) {
  return {
    from: ymd(new Date(new Date(period.periodStart).getTime() + HALF_DAY_MS)),
    to: ymd(new Date(new Date(period.periodEnd).getTime() - HALF_DAY_MS)),
  };
}

// Fetches the feed for one business (the business is the User _id, same as invoice.user).
async function fetchInvoiceFeed({ business, from, to }) {
  const base = process.env.INVOICE_SERVICE_URL;
  const key = process.env.INTERNAL_SERVICE_KEY;
  if (!base || !key) {
    throw new ServiceError(
      "The invoice feed is not configured (set INVOICE_SERVICE_URL and INTERNAL_SERVICE_KEY)",
      503
    );
  }
  if (typeof fetch !== "function") {
    throw new ServiceError("This server needs Node 18 or newer to read the invoice feed", 500);
  }

  const query = new URLSearchParams({ userId: String(business), from, to });
  const url = `${base.replace(/\/+$/, "")}/api/internal/vat-feed?${query}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  let res;
  try {
    res = await fetch(url, { headers: { "x-internal-key": key }, signal: controller.signal });
  } catch (err) {
    const timedOut = err && err.name === "AbortError";
    throw new ServiceError(
      timedOut ? "The invoice service took too long to answer" : "Could not reach the invoice service",
      502
    );
  } finally {
    clearTimeout(timer);
  }

  let data = null;
  try {
    data = await res.json();
  } catch (err) {
    data = null;
  }

  if (!res.ok) {
    const reason = data && data.message ? data.message : `status ${res.status}`;
    throw new ServiceError(`The invoice service refused the request: ${reason}`, 502);
  }
  if (!data || !Array.isArray(data.items)) {
    throw new ServiceError("The invoice service sent an unexpected answer", 502);
  }

  return data; // { from, to, generatedAt, count, summary, items }
}

module.exports = { periodToFeedRange, fetchInvoiceFeed };