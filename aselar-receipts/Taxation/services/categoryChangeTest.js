// Taxation/services/categoryChangeTest.js
// Throwaway check of the filing category change, using made-up businesses and a simulated clock.
// It writes periods for random business ids and deletes them again, so no real account is touched.
// Run it from the Taxation folder:
//   node services/categoryChangeTest.js

require("dotenv").config({ path: require("path").join(__dirname, "..", ".env") });
const { mongoose, connectDB } = require("../../Shared/config");
const { VatProfile, VatPeriod } = require("../models/vatModels");
const p = require("./periodService");

let failures = 0;

const check = (label, ok, extra = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra ? "  " + extra : ""}`);
  if (!ok) failures += 1;
};
const ymd = (d) => p.toLocalYmd(d, "BW");
const show = (periods) =>
  periods.forEach((x) => console.log(`        ${ymd(x.periodStart)} to ${ymd(x.periodEnd)}   due ${ymd(x.dueDate)}`));
// Each period must start exactly 1 ms after the previous one ends: no gap, no overlap.
const contiguous = (periods) => periods.every((x, i) => i === 0 || x.periodStart.getTime() === periods[i - 1].periodEnd.getTime() + 1);

const expectError = async (label, status, work) => {
  try {
    await work();
    check(label, false, "(no error was raised)");
  } catch (err) {
    check(label, err.status === status, `(${err.status}: ${String(err.message).slice(0, 80)})`);
  }
};

// ---------------------------------------------------------------------------
// Scenario 1: A, with a change to C scheduled in December, then time moves on to April
// ---------------------------------------------------------------------------
async function scheduledChange() {
  console.log("\nScenario 1: Category A, change to C scheduled in December, clock moved on to April");
  const business = new mongoose.Types.ObjectId();
  try {
    await VatProfile.create({ business, category: "A", firstPeriodStart: new Date("2026-07-31T22:00:00Z") }); // 1 Aug 2026

    const december = new Date("2026-12-09T10:00:00Z");
    let profile = await VatProfile.findOne({ business }).lean();
    await p.syncPeriods(profile, december);
    let periods = await VatPeriod.find({ business }).sort({ periodStart: 1 }).lean();
    check("three A periods exist in December", periods.length === 3, `(found ${periods.length})`);

    await expectError("A to B is refused", 409, () =>
      p.scheduleCategoryChange({ business, category: "B", effectiveFrom: "2027-02-01", userId: business, now: december })
    );
    await expectError("a date that is not a period start is refused", 400, () =>
      p.scheduleCategoryChange({ business, category: "C", effectiveFrom: "2027-03-01", userId: business, now: december })
    );

    const change = await p.scheduleCategoryChange({ business, category: "C", effectiveFrom: "2027-02-01", userId: business, now: december });
    check("the change to C from 2027-02-01 is accepted", change.category === "C" && change.effectiveFrom === "2027-02-01");

    await expectError("a second change while one is pending is refused", 409, () =>
      p.scheduleCategoryChange({ business, category: "C", effectiveFrom: "2027-04-01", userId: business, now: december })
    );

    let state = await p.categoryState({ business, now: december });
    check(
      "the state shows it pending, with no other options",
      state.current === "A" && Boolean(state.pending) && state.pending.category === "C" && state.options.length === 0
    );

    // Time moves on to April: the change has started and the new periods are created.
    const april = new Date("2027-04-15T10:00:00Z");
    profile = await VatProfile.findOne({ business }).lean();
    const result = await p.syncPeriods(profile, april);
    check("three monthly periods are created when the date arrives", result.created === 3, `(created ${result.created})`);

    periods = await VatPeriod.find({ business }).sort({ periodStart: 1 }).lean();
    show(periods);
    check("six periods in total", periods.length === 6, `(found ${periods.length})`);
    check("no gaps and no overlaps", contiguous(periods));
    check(
      "A periods first, switch on 2027-02-01, last period ends 2027-04-30",
      ymd(periods[0].periodStart) === "2026-08-01" && ymd(periods[3].periodStart) === "2027-02-01" && ymd(periods[5].periodEnd) === "2027-04-30"
    );
    check("the first monthly period is one month long", ymd(periods[3].periodEnd) === "2027-02-28");

    const again = await p.syncPeriods(profile, april);
    check("running it again creates nothing", again.created === 0);

    state = await p.categoryState({ business, now: april });
    check("the category in effect is now C, with nothing pending", state.current === "C" && state.pending === null);
    const toA = state.options.find((o) => o.category === "A");
    const toB = state.options.find((o) => o.category === "B");
    check("moving back to A could start 2027-06-01", Boolean(toA) && toA.dates[0] === "2027-06-01", `(${toA ? toA.dates[0] : "none"})`);
    check("moving to B could start 2027-05-01", Boolean(toB) && toB.dates[0] === "2027-05-01", `(${toB ? toB.dates[0] : "none"})`);
  } finally {
    await VatPeriod.deleteMany({ business });
    await VatProfile.deleteMany({ business });
  }
}

// ---------------------------------------------------------------------------
// Scenario 2: C, with a change back to A that has already started
// ---------------------------------------------------------------------------
async function backToTwoMonthly() {
  console.log("\nScenario 2: Category C, change back to A from 2026-12-01, clock at March");
  const business = new mongoose.Types.ObjectId();
  try {
    const profile = {
      business,
      category: "C",
      countryCode: "BW",
      deadlineDays: 28,
      openingCreditThebe: 0,
      firstPeriodStart: new Date("2026-07-31T22:00:00Z"), // 1 Aug 2026
      categoryChanges: [{ category: "A", effectiveFrom: new Date("2026-11-30T22:00:00Z") }], // 1 Dec 2026
    };
    const result = await p.syncPeriods(profile, new Date("2027-03-15T10:00:00Z"));
    check("six periods are created", result.created === 6, `(created ${result.created})`);

    const periods = await VatPeriod.find({ business }).sort({ periodStart: 1 }).lean();
    show(periods);
    check("no gaps and no overlaps", contiguous(periods));
    check(
      "four monthly periods, then Dec-Jan and Feb-Mar",
      ymd(periods[3].periodEnd) === "2026-11-30" &&
        ymd(periods[4].periodStart) === "2026-12-01" &&
        ymd(periods[4].periodEnd) === "2027-01-31" &&
        ymd(periods[5].periodEnd) === "2027-03-31"
    );
  } finally {
    await VatPeriod.deleteMany({ business });
  }
}

(async () => {
  try {
    await connectDB();
    await scheduledChange();
    await backToTwoMonthly();
    console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
  } catch (err) {
    console.error("\nThe test stopped:", err.message);
    failures += 1;
  } finally {
    await mongoose.disconnect();
    process.exit(failures === 0 ? 0 : 1);
  }
})();