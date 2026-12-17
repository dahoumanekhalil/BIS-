// PII-safe error description for server logs.
//
// Never log a raw error object or `err.message`: Prisma's
// "Invalid `prisma.x.create()` invocation" messages embed the full query
// arguments (names, emails, phone numbers, tokens), and transport / SMTP
// errors routinely echo recipient addresses. Logs usually have wider access
// and longer retention than the database, so only the error CLASS and its
// machine-readable CODE are emitted — enough to triage, nothing personal.

export function safeErr(err: unknown): string {
  if (!(err instanceof Error)) return typeof err === "object" && err !== null ? "non-Error object" : typeof err;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" || typeof code === "number"
    ? `${err.name} [${String(code)}]`
    : err.name;
}
