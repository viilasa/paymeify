import { z } from "zod";

import { MAX_CLIENT_EMAILS, joinClientEmails, parseClientEmails } from "@/lib/emails";
import { SUPPORTED_CURRENCIES } from "@/lib/format";
import { normalizePhone } from "@/lib/phone";
import { isValidUpiId } from "@/lib/upi";

const currencyCodes = SUPPORTED_CURRENCIES.map((c) => c.code) as [string, ...string[]];

const trimmed = (max: number) => z.string().trim().max(max);
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((value) => (value === "" ? null : value))
    .nullable();

/** True for a real calendar date in YYYY-MM-DD (rejects 2026-13-45, 2026-02-30). */
function isCalendarDate(value: string): boolean {
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

const optionalDate = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use the date picker")
  .refine(isCalendarDate, "Enter a real date")
  .or(z.literal(""))
  .transform((value) => (value === "" ? null : value))
  .nullable();

const dueAfterStart = {
  check: (data: { start_date: string | null; due_date: string | null }) =>
    !data.start_date || !data.due_date || data.due_date >= data.start_date,
  options: { path: ["due_date"], message: "Due date can't be before the start date" },
};

export const emailSchema = z.string().trim().min(1, "Email is required").email("Enter a valid email");

export const signupSchema = z.object({
  name: trimmed(80).min(1, "Name is required"),
  email: emailSchema,
  password: z.string().min(8, "Use at least 8 characters").max(72),
});

export const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, "Password is required"),
});

export const forgotPasswordSchema = z.object({ email: emailSchema });

export const resetPasswordSchema = z
  .object({
    password: z.string().min(8, "Use at least 8 characters").max(72),
    confirmPassword: z.string().min(1, "Confirm your password"),
  })
  .refine((data) => data.password === data.confirmPassword, {
    path: ["confirmPassword"],
    message: "Passwords do not match",
  });

export const profileSchema = z.object({
  name: trimmed(80).min(1, "Name is required"),
  business_name: optionalText(80),
});

export const upiIdSchema = z.object({
  upi_id: z
    .string()
    .trim()
    .max(128)
    .refine((value) => value === "" || isValidUpiId(value), {
      message: "Enter a UPI ID like name@okhdfcbank",
    })
    .transform((value) => (value === "" ? null : value))
    .nullable(),
});

/** Optional reference the client types in after paying, e.g. a UPI UTR. */
export const paymentReportSchema = z.object({
  position: z.number().int().positive().max(1000),
  reference: z
    .string()
    .trim()
    .max(64, "Keep the reference under 64 characters")
    .regex(/^[a-zA-Z0-9-]*$/, "Use only letters, numbers, and dashes")
    .nullish()
    .transform((value) => (value ? value : null)),
});

export const milestoneInputSchema = z.object({
  title: trimmed(120).min(1, "Milestone title is required"),
  description: optionalText(500),
  amount: z
    .number({ message: "Enter an amount" })
    .finite("Enter a valid amount")
    .min(0, "Amount cannot be negative")
    .max(99_999_999, "Amount is too large")
    // Razorpay and Dodo can't charge under 1.00 (Stripe: 0.50).
    .refine((value) => value === 0 || value >= 1, "Use 0, or at least 1.00 — gateways can't charge less"),
  due_date: optionalDate,
});

export const projectSchema = z.object({
  name: trimmed(120).min(1, "Project name is required"),
  client_name: trimmed(120).min(1, "Client name is required"),
  // One or more addresses, stored comma-separated.
  client_email: z
    .string()
    .trim()
    .max(2000)
    .transform((value) => parseClientEmails(value))
    .refine((emails) => emails.length <= MAX_CLIENT_EMAILS, {
      message: `Add at most ${MAX_CLIENT_EMAILS} client emails`,
    })
    .superRefine((emails, ctx) => {
      const bad = emails.find(
        (email) => email.length > 160 || !z.string().email().safeParse(email).success,
      );
      if (bad) ctx.addIssue({ code: "custom", message: `“${bad}” is not a valid email` });
    })
    .transform((emails) => (emails.length ? joinClientEmails(emails) : null))
    .nullable(),
  client_phone: z
    .string()
    .trim()
    .max(20)
    .refine((value) => value === "" || Boolean(normalizePhone(value)), {
      message: "Enter a valid mobile number",
    })
    .transform((value) => normalizePhone(value))
    .nullable(),
  description: optionalText(1000),
  currency: z.enum(currencyCodes, { message: "Choose a currency" }),
  start_date: optionalDate,
  due_date: optionalDate,
});

export const createProjectSchema = projectSchema
  .extend({
    milestones: z
      .array(milestoneInputSchema)
      .min(1, "Add at least one milestone")
      .max(30, "That is a lot of milestones — keep it under 30"),
  })
  .refine(dueAfterStart.check, dueAfterStart.options);

export const projectSettingsSchema = projectSchema
  .extend({
    status: z.enum(["draft", "active", "completed", "archived"]),
    reminders_enabled: z.boolean(),
  })
  .refine(dueAfterStart.check, dueAfterStart.options);

export const milestoneStatusSchema = z.enum(["pending", "in_progress", "completed"]);

export const paymentConnectionSchema = z
  .object({
    provider: z.enum(["razorpay", "stripe", "dodo"]),
    // Dodo has no key id — only an API key — so it may be blank there.
    key_id: trimmed(80),
    secret: z.string().trim().min(8, "Enter the secret key").max(256),
    webhook_secret: z.string().trim().min(8, "Enter the webhook secret").max(256),
  })
  // Stripe authenticates with the secret key alone; only Razorpay needs a key id.
  .refine((data) => data.provider !== "razorpay" || data.key_id.length >= 4, {
    path: ["key_id"],
    message: "Enter the key id",
  });

/** Collapses a ZodError into `{ fieldName: firstMessage }`. */
export function fieldErrorsFrom(error: z.ZodError): Record<string, string> {
  const result: Record<string, string> = {};
  for (const issue of error.issues) {
    const key = issue.path.join(".");
    if (key && !(key in result)) result[key] = issue.message;
  }
  return result;
}

/** Parses a money string from a form input into a number. */
export function parseAmount(value: FormDataEntryValue | null): number {
  if (typeof value !== "string") return Number.NaN;
  const cleaned = value.replace(/[,\s]/g, "");
  if (cleaned === "") return Number.NaN;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? Math.round(parsed * 100) / 100 : Number.NaN;
}
