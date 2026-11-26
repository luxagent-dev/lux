export function secretInput(value: string) {
  return /(?:sk-[A-Za-z0-9_-]{16,}|lux_[A-Za-z0-9_-]{43}|\b(?:password|api_key|apiKey|token|secret)["']?\s*[:=]\s*\S+)/i.test(
    value,
  );
}
