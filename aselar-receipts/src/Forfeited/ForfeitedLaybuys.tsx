import React, { useCallback, useEffect, useState } from 'react';
import axios from 'axios';
import { toast } from 'react-toastify';
import styles from './ForfeitedLaybuy.module.css';

interface Forfeit {
  _id: string;
  receiptsNumber?: string;
  createdAt: string;
  total: number;
  cashPaid: number;
  items: { name: string; quantity: number; price: number; totalPrice: number }[];
  laybuy: {
    dueDate: string;
    graceEndsAt: string;
    forfeitedAt: string;
    balanceRemaining: number;
    restockedAt?: string | null;
    restockFailed?: string[];
  };
}

const TZ = 'Africa/Gaborone';

// ISO week number and week-year of the Gaborone calendar date
const isoWeek = (value: string) => {
  const [y, m, d] = new Date(value).toLocaleDateString('en-CA', { timeZone: TZ }).split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  date.setUTCDate(date.getUTCDate() + 4 - (date.getUTCDay() || 7)); // Thursday of this week
  const year = date.getUTCFullYear();
  const week = Math.ceil(((date.getTime() - Date.UTC(year, 0, 1)) / 86400000 + 1) / 7);
  return { week, year };
};

const when = (value: string, withTime = true) => {
  const date = new Date(value).toLocaleDateString('en-GB', {
    timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric',
  });
  const time = withTime
    ? `, ${new Date(value).toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit' })}`
    : '';
  const { week, year } = isoWeek(value);
  return `${date}${time} · Week ${week}, ${year}`;
};

const money = (n: number) => `BWP ${n.toFixed(2)}`;
const api = () => `${import.meta.env.VITE_CATEGORIES_SERVICE_URL}api/laybuy-forfeits`;
const auth = () => ({ headers: { Authorization: `Bearer ${localStorage.getItem('token')}` } });

const ForfeitedLaybuys: React.FC<{ onForfeit?: () => void }> = ({ onForfeit }) => {
  const [records, setRecords] = useState<Forfeit[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false); // closed until the + is clicked
  const [savingId, setSavingId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await axios.get(api(), { ...auth(), params: { _t: Date.now() } });
      setRecords(res.data.data || []);
      setFailed(false);
      if (res.data.newlyForfeited > 0) {
        toast.warning(`${res.data.newlyForfeited} unpaid lay-buy(s) expired and were processed. See Expired lay-buys.`, {
          toastId: 'laybuy-forfeit', autoClose: false,
        });
        onForfeit?.();
      }
    } catch (err) {
      setFailed(true);
      console.error('Failed to load forfeited lay-buys', err);
      toast.error('Could not check expired lay-buys', { toastId: 'laybuy-forfeit-error' });
    } finally {
      setLoading(false);
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // runs on mount even while closed, so expired lay-buys are still processed
  useEffect(() => {
    load();
    const timer = setInterval(load, 60 * 60 * 1000);
    return () => clearInterval(timer);
  }, [load]);

  const markRestocked = async (id: string) => {
    setSavingId(id);
    try {
      await axios.put(`${api()}/${id}/restocked`, {}, auth());
      await load();
      toast.success('Marked as added to stock');
    } catch (err: any) {
      toast.error(err.response?.data?.message || 'Could not update');
    } finally {
      setSavingId(null);
    }
  };

  const waiting = records.filter((r) => !r.laybuy.restockedAt).length;

  return (
    <section className={styles.wrap}>
      <button
        type="button"
        className={styles.header}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        <span className={styles.title}>Expired lay-buys</span>
        {!loading && !failed && <span className={styles.count}>{records.length}</span>}
        {waiting > 0 && <span className={styles.warn}>{waiting} to check</span>}
        {failed && <span className={styles.warn}>Could not load</span>}
        <span className={styles.toggle} aria-hidden="true">{open ? '−' : '+'}</span>
      </button>

      {open && (
        <div className={styles.body}>
          {loading && <p className={styles.muted}>Checking expired lay-buys…</p>}
          {!loading && records.length === 0 && (
            <p className={styles.muted}>{failed ? 'Could not check expired lay-buys.' : 'No expired lay-buys.'}</p>
          )}

          {records.map((r) => (
            <article key={r._id} className={styles.card}>
              <h3>Receipt {r.receiptsNumber || r._id.slice(-6)}</h3>

              <dl className={styles.dates}>
                <dt>Sold</dt><dd>{when(r.createdAt)}</dd>
                <dt>Payment was due</dt><dd>{when(r.laybuy.dueDate, false)}</dd>
                <dt>Allowance ended</dt><dd>{when(r.laybuy.graceEndsAt)}</dd>
                <dt>Expired by system</dt><dd>{when(r.laybuy.forfeitedAt)}</dd>
                {r.laybuy.restockedAt && (<><dt>Added to stock</dt><dd>{when(r.laybuy.restockedAt)}</dd></>)}
              </dl>

              <ul className={styles.items}>
                {r.items.map((item, i) => (
                  <li key={i}>
                    <span>{item.name} × {item.quantity} @ {money(item.price)}</span>
                    <strong>{money(item.totalPrice)}</strong>
                  </li>
                ))}
              </ul>

              <p className={styles.muted}>
                Total {money(r.total)} · Paid {money(r.cashPaid)} · Unpaid {money(r.laybuy.balanceRemaining)}
              </p>

              {r.laybuy.restockedAt ? (
                <span className={styles.done}>✓ In stock</span>
              ) : (
                <>
                  <p className={styles.alert}>
                    {r.laybuy.restockFailed?.length
                      ? `Not added automatically: ${r.laybuy.restockFailed.join(', ')}. Add these by hand.`
                      : 'Restock did not finish. Check Stock History before adding anything.'}
                  </p>
                  <button
                    type="button"
                    className={styles.button}
                    disabled={savingId === r._id}
                    onClick={() => markRestocked(r._id)}
                  >
                    {savingId === r._id ? 'Saving…' : 'I have fixed the stock'}
                  </button>
                </>
              )}
            </article>
          ))}
        </div>
      )}
    </section>
  );
};

export default ForfeitedLaybuys;