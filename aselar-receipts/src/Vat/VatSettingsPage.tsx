// src/Vat/VatSettingsPage.tsx
// The business's VAT settings. Some settings decide how periods are created, so once periods
// exist they are locked in the form (changing them would overlap the periods already made).
// The filing category is changed from its own card: a change starts on the first day of a later
// period and never touches periods that already exist.
// A business with no settings yet lands here first and sees a short welcome.

import { useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import s from "./Vat.module.css";
import type { VatCategory, VatDataSource, VatProfile, VatProfileInput } from "./types";
import { VatApiError, cancelCategoryChange, getCategoryState, getProfile, saveProfile, scheduleCategoryChange } from "./vatApi";
import { parsePulaToThebe, periodStartDay, thebeToInput } from "./format";
import { ConfirmDialog, ErrorBox, Loading, Notice, messageOf, useLoad, useNotice, useVatPaths } from "./Ui";

interface FormState {
  vatNumber: string;
  category: VatCategory;
  dataSource: VatDataSource;
  ratePercent: string;
  pricesInclusive: boolean;
  deadlineDays: string;
  firstPeriodStart: string;
  openingCredit: string;
  lateClaimPolicy: "warn" | "block";
}

const CATEGORY_TEXT: Record<VatCategory, string> = {
  A: "Every 2 months: periods end Jan, Mar, May, Jul, Sep, Nov (Category A)",
  B: "Every 2 months: periods end Feb, Apr, Jun, Aug, Oct, Dec (Category B)",
  C: "Every month: for turnover above P12,000,000 (Category C)",
};

/** "2027-02-01" as "1 February 2027". Noon avoids any time zone moving the day. */
const longDate = (ymd: string): string =>
  new Date(`${ymd}T12:00:00`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });

function initial(profile: VatProfile | null): FormState {
  return {
    vatNumber: profile?.vatNumber ?? "",
    // The category in effect today (after a change has started it differs from the first period's).
    category: profile?.currentCategory ?? profile?.category ?? "A",
    dataSource: profile?.dataSource ?? "invoices",
    ratePercent: String(profile?.ratePercent ?? 14),
    pricesInclusive: profile?.pricesInclusive ?? false,
    deadlineDays: String(profile?.deadlineDays ?? 28),
    firstPeriodStart: profile?.firstPeriodStart ? periodStartDay(profile.firstPeriodStart) : "",
    openingCredit: profile ? thebeToInput(profile.openingCreditThebe) : "",
    lateClaimPolicy: profile?.lateClaimPolicy ?? "warn",
  };
}

/** Messages from the server, including the list a schema validation sends. */
function serverMessage(error: unknown): string {
  const text = messageOf(error);
  if (error instanceof VatApiError && Array.isArray(error.details)) {
    return `${text}: ${error.details.filter((d): d is string => typeof d === "string").join(" ")}`;
  }
  return text;
}

export default function VatSettingsPage() {
  const paths = useVatPaths();
  const loaded = useLoad(getProfile, []);

  if (loaded.error && !loaded.data && loaded.loading === false) return <ErrorBox message={loaded.error} onRetry={loaded.reload} />;
  if (loaded.loading && loaded.data === undefined) return <Loading />;

  // The form starts from what was loaded (null means: not set up yet).
  return <SettingsForm profile={loaded.data ?? null} backTo={paths.periods} />;
}

// ---------------------------------------------------------------------------
// the filing category card
// ---------------------------------------------------------------------------

function CategoryCard() {
  const state = useLoad(getCategoryState, []);
  const note = useNotice();
  const [pickCategory, setPickCategory] = useState<VatCategory | "">("");
  const [pickDate, setPickDate] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  if (state.error && !state.data) return <ErrorBox message={state.error} onRetry={state.reload} />;
  if (!state.data) return <Loading />;

  const { current, pending, options } = state.data;

  // What the pickers show: the chosen category if it is still offered, else the first one.
  const option = options.find((o) => o.category === pickCategory) ?? options[0];
  const date = option ? (option.dates.includes(pickDate) ? pickDate : option.dates[0]) : "";

  async function schedule() {
    if (!option || !date) return;
    setBusy(true);
    note.clear();
    try {
      await scheduleCategoryChange(option.category, date);
      setConfirming(false);
      note.success(`Done. You will file as Category ${option.category} from ${longDate(date)}.`);
      state.reload();
    } catch (err) {
      setConfirming(false);
      note.error(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  async function cancel() {
    setBusy(true);
    note.clear();
    try {
      await cancelCategoryChange();
      note.success("The scheduled change was cancelled. You keep filing as you do now.");
      state.reload();
    } catch (err) {
      note.error(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={`${s.card} ${s.stack}`}>
      <div>
        <h2>Filing category</h2>
        <div className={s.muted}>You currently file as: {CATEGORY_TEXT[current]}</div>
      </div>

      {note.notice && (
        <Notice kind={note.notice.kind} onClose={note.clear}>
          {note.notice.text}
        </Notice>
      )}

      {pending && (
        <Notice kind="info">
          <div>
            From <strong>{longDate(pending.effectiveFrom)}</strong> you will file as {CATEGORY_TEXT[pending.category]}. Your existing periods are not changed. The new periods are
            created when that date arrives.
          </div>
          <div style={{ marginTop: 8 }}>
            <button type="button" className={s.button} disabled={busy} onClick={cancel}>
              {busy ? "Working…" : "Cancel this change"}
            </button>
          </div>
        </Notice>
      )}

      {!pending && option && (
        <div className={s.stack}>
          <div className={s.muted}>
            If BURS has moved you to a different category (for example monthly filing once your turnover passes P12,000,000), schedule the change here. It can only start on the first
            day of a new period, after your current period ends.
          </div>
          <div className={s.formGrid}>
            <div className={s.field}>
              <label htmlFor="cc-category">Change to</label>
              <select id="cc-category" value={option.category} onChange={(e) => setPickCategory(e.target.value as VatCategory)}>
                {options.map((o) => (
                  <option key={o.category} value={o.category}>
                    {CATEGORY_TEXT[o.category]}
                  </option>
                ))}
              </select>
            </div>
            <div className={s.field}>
              <label htmlFor="cc-date">Starting on</label>
              <select id="cc-date" value={date} onChange={(e) => setPickDate(e.target.value)}>
                {option.dates.map((d) => (
                  <option key={d} value={d}>
                    {longDate(d)}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className={s.buttonRow}>
            <button type="button" className={`${s.button} ${s.buttonPrimary}`} disabled={busy || !date} onClick={() => setConfirming(true)}>
              Schedule change…
            </button>
          </div>
        </div>
      )}

      {!pending && !option && (
        <div className={s.muted}>
          No change can be scheduled right now. A change can only start on the first day of a new period, after your current one ends, so it is available once your periods have been
          created. Moving directly between Category A and Category B is not offered here; please contact Aselar for that.
        </div>
      )}

      {confirming && option && (
        <ConfirmDialog
          title={`Change to Category ${option.category}?`}
          message={
            <div className={s.stack}>
              <div>
                From <strong>{longDate(date)}</strong> you will file as {CATEGORY_TEXT[option.category]}.
              </div>
              <div>
                Periods that already exist stay exactly as they are. Your current period keeps its dates, and the first period under the new category starts on {longDate(date)}, right
                after it, with no gap. Nothing changes before that date, and you can cancel the change until then.
              </div>
              <div>Only do this if BURS has confirmed the change.</div>
            </div>
          }
          confirmLabel="Schedule change"
          busy={busy}
          onCancel={() => setConfirming(false)}
          onConfirm={schedule}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// the settings form
// ---------------------------------------------------------------------------

function SettingsForm({ profile, backTo }: { profile: VatProfile | null; backTo: string }) {
  const navigate = useNavigate();
  const [form, setForm] = useState<FormState>(() => initial(profile));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const firstTime = profile === null;
  const locked = !firstTime; // category, first period and opening credit are fixed once periods exist
  const savedSource: VatDataSource = profile?.dataSource ?? "invoices";
  const sourceChanged = profile !== null && form.dataSource !== savedSource;

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((previous) => ({ ...previous, [key]: value }));
    setSaved(false);
  };

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError(null);

    const rate = Number(form.ratePercent);
    const days = Number(form.deadlineDays);
    if (form.ratePercent.trim() === "" || !Number.isFinite(rate) || rate < 0 || rate > 100) return setError("The VAT rate must be a number between 0 and 100.");
    if (!Number.isInteger(days) || days < 1 || days > 90) return setError("Days to file must be a whole number between 1 and 90.");

    const input: VatProfileInput = {
      vatNumber: form.vatNumber.trim(),
      dataSource: form.dataSource,
      ratePercent: rate,
      pricesInclusive: form.pricesInclusive,
      deadlineDays: days,
      lateClaimPolicy: form.lateClaimPolicy,
    };

    if (!locked) {
      const credit = form.openingCredit.trim() === "" ? 0 : parsePulaToThebe(form.openingCredit);
      if (credit === null || credit < 0) return setError("The credit brought forward must be an amount such as 1,250.50, or blank.");
      input.openingCreditThebe = credit;
      input.category = form.category;
      // The first day of the first period, at midnight in Botswana.
      if (form.firstPeriodStart) input.firstPeriodStart = `${form.firstPeriodStart}T00:00:00+02:00`;
    }

    setSaving(true);
    try {
      await saveProfile(input);
      if (firstTime) navigate(backTo); // first time: on to the periods
      else {
        setSaved(true);
        setSaving(false);
      }
    } catch (err) {
      setError(serverMessage(err));
      setSaving(false);
    }
  }

  return (
    <div className={s.stack}>
      <div>
        {!firstTime && (
          <Link to={backTo} className={s.back}>
            ← All periods
          </Link>
        )}
        <h1 style={{ marginTop: firstTime ? 0 : 6 }}>{firstTime ? "Welcome to VAT returns" : "VAT settings"}</h1>
        <div className={s.muted}>
          {firstTime
            ? "Aselar prepares your VAT return from your invoices and purchases. Before it can start, it needs to know how you file."
            : "These settings decide how your periods and figures are worked out."}
        </div>
      </div>

      {firstTime && (
        <Notice kind="info">
          Tell us your VAT number, how often you file (BURS tells you your category) and the day your first period starts. Your first filing category and first period cannot be changed
          after you save, so check them against your BURS registration first. Everything else can be changed later.
        </Notice>
      )}

      {!firstTime && <CategoryCard />}

      {error && (
        <Notice kind="error" onClose={() => setError(null)}>
          {error}
        </Notice>
      )}
      {saved && <Notice kind="success">Settings saved.</Notice>}

      <form className={`${s.card} ${s.stack}`} onSubmit={submit} noValidate>
        <div className={s.formGrid}>
          <div className={s.field}>
            <label htmlFor="st-vat">VAT number (TIN)</label>
            <input id="st-vat" type="text" value={form.vatNumber} onChange={(e) => set("vatNumber", e.target.value)} />
          </div>

          <div className={s.field}>
            <label htmlFor="st-category">{locked ? "Filing category" : "How often do you file?"}</label>
            <select id="st-category" value={form.category} disabled={locked} onChange={(e) => set("category", e.target.value as VatCategory)}>
              <option value="A">{CATEGORY_TEXT.A}</option>
              <option value="B">{CATEGORY_TEXT.B}</option>
              <option value="C">{CATEGORY_TEXT.C}</option>
            </select>
            <div className={s.hint}>
              {locked
                ? 'This is the category you file under today. To move to a different one, use "Filing category" above.'
                : "BURS tells you which category you are in. Choose carefully: you cannot change it after saving, except by scheduling a change later."}
            </div>
          </div>

          <div className={s.field}>
            <label htmlFor="st-first">First period starts on</label>
            <input id="st-first" type="date" value={form.firstPeriodStart} disabled={locked} onChange={(e) => set("firstPeriodStart", e.target.value)} />
            <div className={s.hint}>{locked ? "Locked once periods exist." : "The first day of the first period to prepare. Leave blank to start with the current period."}</div>
          </div>

          <div className={s.field}>
            <label htmlFor="st-credit">Credit brought forward (P)</label>
            <input id="st-credit" type="text" inputMode="decimal" value={form.openingCredit} disabled={locked} onChange={(e) => set("openingCredit", e.target.value)} />
            <div className={s.hint}>{locked ? "Locked once periods exist." : "Any VAT credit from before your first period. Leave blank for none."}</div>
          </div>

          <div className={`${s.field} ${s.fieldWide}`}>
            <label htmlFor="st-source">Where do your VAT lines come from?</label>
            <select id="st-source" value={form.dataSource} onChange={(e) => set("dataSource", e.target.value as VatDataSource)}>
              <option value="invoices">My Aselar invoices and purchases (recommended)</option>
              <option value="import">An imported file (Excel or CSV)</option>
            </select>
            <div className={s.hint}>
              With invoices, each period fills itself from your Aselar sales and purchases, every night and whenever you press "Sync from invoices". With an imported file, nothing is
              taken from invoices. A period that already has imported lines is never synced from invoices, whatever you choose here.
            </div>
            {sourceChanged && (
              <div className={s.hint} style={{ color: "var(--vat-warn)" }}>
                Changing this does not remove lines already in your periods. It only decides where new lines come from. A period that ends up with lines from both sources would
                count the same sales twice, so reject the old lines first if you are switching a period over.
              </div>
            )}
          </div>

          <div className={s.field}>
            <label htmlFor="st-rate">VAT rate (%)</label>
            <input id="st-rate" type="text" inputMode="decimal" value={form.ratePercent} onChange={(e) => set("ratePercent", e.target.value)} />
          </div>

          <div className={s.field}>
            <label htmlFor="st-days">Days to file after a period ends</label>
            <input id="st-days" type="text" inputMode="numeric" value={form.deadlineDays} onChange={(e) => set("deadlineDays", e.target.value)} />
            <div className={s.hint}>Applies to periods created from now on.</div>
          </div>

          <div className={s.field}>
            <label htmlFor="st-late">Invoices dated outside the period</label>
            <select id="st-late" value={form.lateClaimPolicy} onChange={(e) => set("lateClaimPolicy", e.target.value as "warn" | "block")}>
              <option value="warn">Warn me (it may be a late claim)</option>
              <option value="block">Treat purchases like this as an issue to fix</option>
            </select>
          </div>

          <div className={s.field}>
            <label className={s.checkbox}>
              <input type="checkbox" checked={form.pricesInclusive} onChange={(e) => set("pricesInclusive", e.target.checked)} />
              <span>My prices include VAT</span>
            </label>
          </div>
        </div>

        <div className={s.buttonRow}>
          {!firstTime && (
            <Link to={backTo} className={s.button} style={{ textDecoration: "none" }}>
              Cancel
            </Link>
          )}
          <button type="submit" className={`${s.button} ${s.buttonPrimary}`} disabled={saving}>
            {saving ? "Saving…" : firstTime ? "Save and start" : "Save settings"}
          </button>
        </div>
      </form>
    </div>
  );
}