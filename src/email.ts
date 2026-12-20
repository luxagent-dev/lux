import { ensure } from "./domain.ts";
import { safeRequest } from "./network.ts";
import { localRuntime } from "./runtime.ts";

export type EmailMessage = {
  to: string;
  subject: string;
  text: string;
  // Repeating a key within 24 hours does not send a second email.
  idempotencyKey?: string;
  // Lets the mail app show its own unsubscribe button (RFC 8058).
  unsubscribeUrl?: string;
};

function emailEndpoint() {
  const url = new URL(process.env.EMAIL_API_URL || "https://api.resend.com");
  ensure(
    url.protocol === "https:" ||
      (localRuntime() &&
        url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)),
    "EMAIL_API_URL must use HTTPS.",
    503,
  );
  return `${url.origin}/emails`;
}

export function emailAvailable() {
  return !!process.env.RESEND_API_KEY && !!process.env.LUX_EMAIL_FROM;
}

export function emailRequest({
  to,
  subject,
  text,
  idempotencyKey,
  unsubscribeUrl,
}: EmailMessage) {
  ensure(emailAvailable(), "Email is not set up on this Lux instance.", 503);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    authorization: `Bearer ${process.env.RESEND_API_KEY}`,
    ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
  };
  return {
    target: emailEndpoint(),
    body: JSON.stringify({
      from: process.env.LUX_EMAIL_FROM,
      to: [to],
      subject,
      text,
      ...(unsubscribeUrl
        ? {
            headers: {
              "List-Unsubscribe": `<${unsubscribeUrl}>`,
              "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
            },
          }
        : {}),
    }),
    headers,
  };
}

export async function sendEmail(message: EmailMessage) {
  const request = emailRequest(message);
  const response = await safeRequest(request.target, {
    method: "POST",
    body: request.body,
    headers: request.headers,
    allowLocal: localRuntime(),
    signal: AbortSignal.timeout(10000),
    maxBytes: 0,
  });
  ensure(
    response.status >= 200 && response.status < 300,
    `The email provider returned HTTP ${response.status}.`,
    502,
  );
}
