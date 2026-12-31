import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cronFor,
  describeCron,
  monthlyRunLimit,
  readSchedule,
} from "../web/schedule/schedule-form.ts";

// Failure cases: an unscheduled agent reads as scheduled; a schedule the
// simple controls cannot represent (an interval, a step or range in a time
// field, a run-count suffix, a start date, or a monthly cap below the
// schedule's own maximum) reads as simple, so the next save silently rewrites
// it; Sunday written as 7 or a day range is misread; a written expression does
// not read back as the same choice; the derived monthly cap is too small for
// the longest month; or the description names the wrong days or time.

const base = {
  scheduled: true,
  scheduleType: "cron" as const,
  scheduleStartAt: "",
  maxRunsPerMonth: 1000,
};
const read = (cronExpression: string, extra: Partial<typeof base> = {}) =>
  readSchedule({ ...base, cronExpression, ...extra });

test("an unscheduled agent reads as off", () => {
  assert.deepEqual(read("0 9 * * *", { scheduled: false }), {
    frequency: "off",
  });
});

test("schedules the simple controls cannot show read as custom", () => {
  for (const cron of [
    "*/15 * * * *",
    "0 9-17 * * *",
    "0 9 1 * *",
    "0 9 * 1 *",
    "0 9 * * MON-FRI",
    "0 9 * * 1-5 x4",
    "30 * * * *",
    "0 9 * * 1/2",
    "0 9,17 * * *",
    "0 24 * * *",
    "60 9 * * *",
  ])
    assert.equal(read(cron).frequency, "custom", cron);
  assert.equal(
    readSchedule({ ...base, scheduleType: "interval", cronExpression: "" })
      .frequency,
    "custom",
  );
  assert.equal(
    read("0 9 * * *", { scheduleStartAt: "2027-01-01T09:00" }).frequency,
    "custom",
  );
  assert.equal(
    read("0 9 * * *", { maxRunsPerMonth: 30 }).frequency,
    "custom",
    "A cap below 31 daily runs limits the schedule, so it must stay visible.",
  );
});

test("simple schedules read back from their cron expressions", () => {
  assert.deepEqual(read("0 * * * *"), {
    frequency: "hourly",
    days: [0, 1, 2, 3, 4, 5, 6],
    time: "09:00",
  });
  assert.deepEqual(read("5 9 * * *"), {
    frequency: "daily",
    days: [0, 1, 2, 3, 4, 5, 6],
    time: "09:05",
  });
  assert.deepEqual(read("0 9 * * 1-5"), {
    frequency: "weekly",
    days: [1, 2, 3, 4, 5],
    time: "09:00",
  });
  assert.deepEqual(read("30 17 * * 7,6"), {
    frequency: "weekly",
    days: [0, 6],
    time: "17:30",
  });
  assert.deepEqual(read("0 9 * * 0-6").frequency, "daily");
});

test("each choice writes an expression that reads back as the same choice", () => {
  const choices = [
    { frequency: "hourly", days: [0, 1, 2, 3, 4, 5, 6], time: "09:00" },
    { frequency: "daily", days: [0, 1, 2, 3, 4, 5, 6], time: "00:00" },
    { frequency: "daily", days: [0, 1, 2, 3, 4, 5, 6], time: "23:59" },
    { frequency: "weekly", days: [1, 3, 5], time: "07:05" },
    { frequency: "weekly", days: [0], time: "12:00" },
  ] as const;
  for (const choice of choices) {
    const cron = cronFor(choice);
    assert.deepEqual(read(cron), choice, cron);
    assert.equal(
      read(cron, { maxRunsPerMonth: monthlyRunLimit(choice) }).frequency,
      choice.frequency,
      "The derived cap must not push the schedule into custom.",
    );
  }
  assert.equal(
    cronFor({
      frequency: "weekly",
      days: [0, 1, 2, 3, 4, 5, 6],
      time: "09:00",
    }),
    "0 9 * * *",
  );
});

test("the monthly cap covers the longest month", () => {
  const all = [0, 1, 2, 3, 4, 5, 6];
  assert.equal(
    monthlyRunLimit({ frequency: "hourly", days: all, time: "" }),
    744,
  );
  assert.equal(
    monthlyRunLimit({ frequency: "daily", days: all, time: "" }),
    31,
  );
  // A 31-day month that starts on a Monday has 23 weekdays.
  assert.equal(
    monthlyRunLimit({ frequency: "weekly", days: [1, 2, 3, 4, 5], time: "" }),
    23,
  );
  assert.equal(
    monthlyRunLimit({ frequency: "weekly", days: [1], time: "" }),
    5,
  );
});

test("descriptions name the days and time", () => {
  assert.equal(describeCron("0 * * * *"), "Every hour");
  assert.equal(describeCron("0 9 * * *"), "Every day at 9:00 AM");
  assert.equal(describeCron("0 9 * * 1-5"), "Every weekday at 9:00 AM");
  assert.equal(
    describeCron("30 17 * * 0,6"),
    "Every Saturday and Sunday at 5:30 PM",
  );
  assert.equal(describeCron("0 0 * * 1"), "Every Monday at 12:00 AM");
  assert.equal(
    describeCron("0 12 * * 1,3,5"),
    "Every Monday, Wednesday, and Friday at 12:00 PM",
  );
  assert.equal(describeCron("*/15 * * * *"), undefined);
});
