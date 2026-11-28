// CSV customer counter.
const fs = require("node:fs");
const rows = fs.readFileSync(process.argv[2], "utf8").trimEnd().split("\n");
console.log(rows.slice(1, -1).length);
