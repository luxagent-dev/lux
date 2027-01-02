import { useState } from "react";
import type { BenchmarkMark } from "../src/benchmarks.ts";
import type { Detail } from "./model.ts";
import { adminRequest, AdminDialog } from "./admin-form.tsx";
import { Input } from "./arc/field.tsx";
import { Select } from "./arc/select.tsx";

const options = {
  confirmed: "Confirmed",
  false_positive: "False positive",
  unchecked: "Automatic",
  out: "Leave out",
};
type Choice = keyof typeof options;
export function MarkBenchmark({
  detail,
  admin,
  initial,
  close,
}: {
  detail: Detail;
  admin: { owner: string; csrf: string };
  initial: BenchmarkMark;
  close: () => void;
}) {
  const [rows, setRows] = useState(() =>
    detail.findings.map(({ id, title }) => {
      const saved = initial.results.find((r) => r.findingId === id);
      const result: Choice =
        saved?.result ?? (initial.marked ? "out" : "unchecked");
      return {
        findingId: id,
        title,
        result,
        pull:
          saved?.pull ?? (initial.marked ? "" : (initial.published[id] ?? "")),
      };
    }),
  );
  const update = (index: number, change: { result?: Choice; pull?: string }) =>
    setRows((values) =>
      values.map((r, i) => (i === index ? { ...r, ...change } : r)),
    );
  const title = initial.marked ? "Edit benchmark" : "Mark as benchmark";
  const save = async () =>
    adminRequest(admin.owner, admin.csrf)(
      `/api/operator/benchmarks/${detail.run.id}`,
      "PUT",
      {
        // A finding that joined the run since isn't in this list, so the
        // save doesn't leave it out.
        shown: rows.map((row) => row.findingId),
        results: rows.flatMap(({ findingId, result, pull }) =>
          result === "out"
            ? []
            : [
                {
                  findingId,
                  result,
                  pull:
                    result === "false_positive"
                      ? undefined
                      : pull.trim() || undefined,
                },
              ],
        ),
      },
    );
  return (
    <AdminDialog
      title={title}
      description={detail.run.investigation?.repository}
      minReason={0}
      submitLabel={initial.marked ? "Save changes" : title}
      save={save}
      close={close}
    >
      {rows.map(({ findingId, title, result, pull }, i) => (
        <div className="benchmark-finding" key={findingId}>
          <b>{title}</b>
          <div>
            <Select
              aria-label={"Result for " + title}
              value={result}
              items={options}
              onValueChange={(value) => update(i, { result: value as Choice })}
            />
            {result !== "false_positive" && result !== "out" && (
              <Input
                aria-label={"Pull request for " + title}
                placeholder="Pull request link"
                value={pull}
                onValueChange={(value) => update(i, { pull: value })}
              />
            )}
          </div>
        </div>
      ))}
    </AdminDialog>
  );
}
