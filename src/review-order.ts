type ReviewDate = { id: string; createdAt?: string };
export function oldestReviewFirst(a: ReviewDate, b: ReviewDate) {
  // Older cached feeds do not include a creation time.
  return (
    (a.createdAt && b.createdAt ? a.createdAt.localeCompare(b.createdAt) : 0) ||
    Number(a.id) - Number(b.id)
  );
}
