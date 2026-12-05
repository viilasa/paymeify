/**
 * A project can have several client emails. They are stored together in
 * `projects.client_email` as a comma-separated list ("a@x.com, b@y.com").
 */

export const MAX_CLIENT_EMAILS = 10;

/** Splits a stored or typed list into trimmed, de-duplicated addresses. */
export function parseClientEmails(value: string | null | undefined): string[] {
  if (!value) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of value.split(/[,;\s]+/)) {
    const email = part.trim();
    if (!email) continue;
    const key = email.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(email);
  }
  return result;
}

/** The first client email: the one gateways get as the customer email. */
export function primaryClientEmail(value: string | null | undefined): string | null {
  return parseClientEmails(value)[0] ?? null;
}

export function joinClientEmails(emails: string[]): string {
  return emails.join(", ");
}
