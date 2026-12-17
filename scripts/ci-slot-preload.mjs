import { takeSlot } from "./ci-slot.mjs";

// The process holds its slot until it exits.
await takeSlot();
delete process.env.LUX_CI_SLOTS;
