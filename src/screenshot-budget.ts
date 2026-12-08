// Screenshots are limited by stored size, not by count, so a run can keep
// enough readable images to show what it tested.
export const MAX_SCREENSHOT_BYTES = 2_000_000;
export const RUN_SCREENSHOT_BUDGET_BYTES = 25_000_000;
// Screenshots saved before sizes were recorded count at the old maximum.
export const LEGACY_SCREENSHOT_BYTES = 120_000;
export const SCREENSHOT_BUDGET_MESSAGE =
  "This run has used its 25 MB screenshot budget.";

export const base64Bytes = (data: string) =>
  Math.floor((data.length * 3) / 4) - (data.match(/=+$/)?.[0].length ?? 0);

// Only fields that hold secrets are hidden: passwords, payment details,
// one-time codes and elements a site marks private. Other text stays readable.
export const MASKED_FIELDS = [
  "input[type=password]",
  "input[autocomplete^=cc-]",
  "input[autocomplete=one-time-code]",
  "input[name*=card i]",
  "input[name*=cvc i]",
  "input[name*=cvv i]",
  "input[name*=iban i]",
  "[data-private]",
].join(",");
