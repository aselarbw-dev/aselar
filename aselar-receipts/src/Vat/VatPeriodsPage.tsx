// src/Vat/VatPeriodsPage.tsx
// The front door of the VAT module: the next deadline, and every tax period with its status.
// A business with no VAT settings yet is sent straight to the settings screen.

import { Link, Navigate } from "react-router-dom";
import s from "./Vat.module.css";
import type { CategoryState, Period, VatCategory } from "./types";
import { getCategoryState, getProfile, listPeriods } from "./vatApi";
import { STATUS_LABEL, dueDay, dueText, dueTone, periodLabel, periodRange, pula } from "./format";
import { Badge, ErrorBox, Loading, useLoad, useVatPaths } from "./Ui";

/** "2027-02-01" as "1 February 2027". Noon avoids any time zone moving the day. */
const longDate = (ymd: string): string =>
  new Date(`${ymd}T12:00:00`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });

const howOften = (category: VatCategory): string => (category === "C" ? "every month" : "every 2 months");

export default function VatPeriodsPage() {
  const paths = useVatPaths();

  // Periods can only be listed once the VAT settings exist, so ask for those first.
  const data = useLoad(async () => {
    const profile = await getProfile();
    if (!profile) return { profile: null, periods: [] as Period[], category: null as CategoryState | null };
    const periods = await listPeriods();
    // The scheduled-change banner is a nicety: if it cannot be loaded, the page still works.
    const category = await getCategoryState().catch(() => null);
    return { profile, periods, category };
  }, []);

  if (data.error && !data.data) return <ErrorBox message={data.error} onRetry={data.reload} />;
  if (!data.data) return <Loading />;

  const { profile, periods, category } = data.data;

  // First visit: nothing can be prepared until the settings exist, so go and set them up.
  if (!profile) return <Navigate to={paths.settings} replace />;

  // The category in effect today (it differs from the first period's once a change has started).
  const currentCategory = category?.current ?? profile.currentCategory ?? profile.category;
  const pending = category?.pending ?? null;

  // The earliest deadline among the periods not yet filed.
  const next = periods
    .filter((p) => p.status !== "filed")
    .sort((a, b) => new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime())[0];
  const bannerClass = next ? { late: s.bannerLate, soon: s.bannerSoon, ok: s.bannerOk, done: s.bannerOk }[dueTone(next)] : "";

  return (
    <div className={s.stack}>
      <div className={s.spread}>
        <div>
          <h1>VAT returns</h1>
          <div className={s.muted}>
            VAT number {profile.vatNumber || "not set"} · Category {currentCategory} ({howOften(currentCategory)}) · {profile.ratePercent}% VAT
          </div>
        </div>
        <Link to={paths.settings} className={s.button} style={{ textDecoration: "none" }}>
          Settings
        </Link>
      </div>

      {pending && (
        <div className={`${s.banner} ${s.bannerOk}`} role="status">
          From {longDate(pending.effectiveFrom)} you will file {howOften(pending.category)} (Category {pending.category}). Your existing periods stay as they are.{" "}
          <Link to={paths.settings} style={{ color: "inherit" }}>
            Details
          </Link>
        </div>
      )}

      {next && (
        <div className={`${s.banner} ${bannerClass}`} role="status">
          {periodLabel(next)} return: {dueText(next).toLowerCase()} (due {dueDay(next)}).{" "}
          <Link to={paths.period(next._id)} style={{ color: "inherit" }}>
            Open it
          </Link>
        </div>
      )}

      {periods.length === 0 ? (
        <div className={`${s.tableWrap} ${s.empty}`}>No periods yet. They appear once your first period has started.</div>
      ) : (
        <div className={s.tableWrap}>
          <table className={s.table}>
            <thead>
              <tr>
                <th>Period</th>
                <th>Dates</th>
                <th>Status</th>
                <th>Deadline</th>
                <th className={s.right}>VAT result</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {periods.map((period) => {
                const tone = { done: s.toneDone, late: s.toneLate, soon: s.toneSoon, ok: "" }[dueTone(period)];
                const net = period.totals?.computedAt ? period.totals.netThebe : undefined;
                return (
                  <tr key={period._id}>
                    <td>
                      <strong>{periodLabel(period)}</strong>
                    </td>
                    <td className={s.muted}>{periodRange(period)}</td>
                    <td>
                      <Badge tone={period.status === "filed" ? "good" : period.status === "ready" || period.status === "exported" ? "info" : "warn"}>{STATUS_LABEL[period.status]}</Badge>
                    </td>
                    <td className={tone}>{dueText(period)}</td>
                    <td className={s.num}>{net === undefined ? "–" : net > 0 ? `${pula(net)} payable` : net < 0 ? `${pula(-net)} credit` : "Nil"}</td>
                    <td className={s.right}>
                      <Link to={paths.period(period._id)} className={`${s.button} ${s.buttonSmall}`} style={{ textDecoration: "none" }}>
                        Open
                      </Link>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}