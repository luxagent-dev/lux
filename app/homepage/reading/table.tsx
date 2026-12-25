import type { ReactNode } from "react";

/** A small table in a card. The first column names the row, and the rest are numbers on the right. */
export function Table({
  head,
  rows,
  total = false,
}: {
  head: ReactNode[];
  rows: ReactNode[][];
  /** Whether the last row adds up the others. */
  total?: boolean;
}) {
  const cell =
    "px-1.5 py-3 text-right first:pl-4 first:text-left last:pr-4 sm:px-6 sm:first:pl-6 sm:last:pr-6 lg:px-8 lg:first:pl-8 lg:last:pr-8";
  return (
    <div className="mt-6 overflow-x-auto rounded-[1.25rem] border border-line-strong bg-card">
      <table className="w-full border-collapse sm:table-fixed text-[1.0625rem] leading-6 tabular-nums">
        <thead>
          <tr className="text-[max(0.9375rem,13px)] text-[#a4a4a2]">
            {head.map((name, index) => (
              <th
                key={index}
                scope="col"
                className={`${cell} align-bottom font-normal first:sm:w-[40%]`}
              >
                {name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, at) => (
            <tr
              key={at}
              className={`border-t border-line ${total && at === rows.length - 1 ? "font-[650]" : "font-medium"}`}
            >
              {row.map((value, index) => (
                <td
                  key={index}
                  className={`${cell} ${index ? "text-ink" : "text-[#ededeb]"}`}
                >
                  {value}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
