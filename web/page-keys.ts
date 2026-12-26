/** Whether a key press is for the page: nothing typed in, held or open. */
export function pageKey(event: KeyboardEvent) {
  const target = event.target as Element | null;
  return !(
    event.defaultPrevented ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey ||
    target?.closest?.(
      "input, textarea, select, [contenteditable], [role=combobox], [role=menu], [role=dialog]",
    ) ||
    document.querySelector(
      "[role=dialog], [role=alertdialog], [role=menu], [role=listbox]",
    )
  );
}
