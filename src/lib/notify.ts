import type { SupabaseClient } from "@supabase/supabase-js";

import { appUrl, cronSecret, msg91Config, msg91MissingReason, resendApiKey, resendFrom } from "@/lib/env";
import { parseClientEmails } from "@/lib/emails";
import { formatDate, formatMoney, formatPosition } from "@/lib/format";
import { invoicePublicUrl } from "@/lib/invoices";
import { projectPortalUrl } from "@/lib/payments";
import { normalizePhone } from "@/lib/phone";
import type { Database } from "@/lib/supabase/types";
import type {
  Invoice,
  Milestone,
  NotificationKind,
  Profile,
  Project,
} from "@/lib/supabase/types";

type Db = SupabaseClient<Database>;

export type NotifyInput = {
  db: Db;
  project: Project;
  profile: Pick<Profile, "name" | "business_name">;
  kind: NotificationKind;
  milestone?: Pick<Milestone, "id" | "title" | "amount" | "position"> &
    Partial<Pick<Milestone, "payment_status">>;
  invoice?: Pick<Invoice, "number" | "line_title" | "amount" | "currency" | "due_date" | "status">;
  /** All milestones, for the project overview in the "project created" email. */
  milestones?: Pick<Milestone, "title" | "description" | "amount" | "due_date" | "position">[];
  /** Paid invoice / receipt email after payment is confirmed. */
  receipt?: boolean;
  skipEmail?: boolean;
  skipSms?: boolean;
};

const REMINDER_COOLDOWN_MS = 3 * 24 * 60 * 60 * 1000;

export function notificationsConfigured(): { email: boolean; sms: boolean } {
  return { email: Boolean(resendApiKey()), sms: msg91MissingReason() === null };
}

function senderName(profile: Pick<Profile, "name" | "business_name">): string {
  return profile.business_name?.trim() || profile.name.trim() || "Your freelancer";
}

type SmsVars = {
  name: string;
  project: string;
  link: string;
  extra: string;
  token: string;
};

function copy(
  input: NotifyInput,
): { subject: string; preview: string; htmlBody: string; sms: string; vars: SmsVars } {
  const from = senderName(input.profile);
  const link = projectPortalUrl(input.project);
  // Nothing to ask for once the milestone is paid (or free).
  const amount =
    input.milestone &&
    input.milestone.payment_status !== "paid" &&
    Number(input.milestone.amount) > 0
      ? formatMoney(Number(input.milestone.amount), input.project.currency)
      : null;
  const vars = (extra: string): SmsVars => ({
    name: from.slice(0, 30),
    project: input.project.name.slice(0, 40),
    link,
    extra: extra.slice(0, 60),
    token: input.project.public_token,
  });

  if (input.kind === "project_created") {
    return {
      subject: `${from} shared “${input.project.name}” with you`,
      preview: `Open your project link to see milestones and pay as work is delivered.`,
      htmlBody: projectCreatedHtml(input, from, link),
      sms: `${from} shared “${input.project.name}”. View and pay: ${link}`,
      vars: vars("Open your project link to track and pay."),
    };
  }

  if (input.kind === "milestone_completed") {
    const title = input.milestone?.title ?? "A milestone";
    const payLine = amount
      ? ` ${title} is complete. Please pay ${amount} on the project link.`
      : ` ${title} is complete.`;
    return {
      subject: `${title} is complete — ${input.project.name}`,
      preview: amount
        ? `${from} marked this milestone complete. Pay ${amount} on your project link.`
        : `${from} marked this milestone complete.`,
      htmlBody: `<p>${escapeHtml(from)} marked <strong>${escapeHtml(title)}</strong> complete on <strong>${escapeHtml(input.project.name)}</strong>.</p>
${amount ? `<p>Amount due: <strong>${escapeHtml(amount)}</strong></p>` : ""}
<p>Open your project link to review and pay. You do not need an account.</p>
<p><a href="${escapeHtml(link)}">${escapeHtml(link)}</a></p>`,
      sms: `${from}:${payLine} ${link}`,
      vars: vars(amount ? `${title} is complete. Please pay ${amount}.` : `${title} is complete.`),
    };
  }

  if (input.kind === "invoice_sent" && input.invoice && input.milestone) {
    const inv = input.invoice;
    const invAmount = formatMoney(Number(inv.amount), inv.currency);
    const invoiceLink = invoicePublicUrl(input.project, inv.number);
    const isPaid = input.receipt || inv.status === "paid";
    if (isPaid) {
      return {
        subject: `Payment received — ${inv.number}`,
        preview: `${from} confirmed payment of ${invAmount} for ${inv.line_title}.`,
        htmlBody: `<p>${escapeHtml(from)} confirmed your payment for <strong>${escapeHtml(input.project.name)}</strong>.</p>
<p><strong>${escapeHtml(inv.number)}</strong> · ${escapeHtml(inv.line_title)} · <strong>${escapeHtml(invAmount)}</strong></p>
<p>Status: <strong>Paid</strong></p>
<p><a href="${escapeHtml(invoiceLink)}" style="display:inline-block;margin:8px 0;padding:10px 16px;background:#f5f5f5;color:#090909;border-radius:8px;text-decoration:none;font-weight:600;">View invoice</a></p>`,
        sms: `${from}: payment received for ${inv.line_title} (${invAmount}). ${invoiceLink}`,
        vars: vars(`Paid ${inv.number}: ${invAmount}`),
      };
    }
    return {
      subject: `Invoice ${inv.number} — ${input.project.name}`,
      preview: `${from} sent invoice ${inv.number} for ${inv.line_title} (${invAmount}).`,
      htmlBody: `<p>${escapeHtml(from)} sent you an invoice for <strong>${escapeHtml(input.project.name)}</strong>.</p>
<p><strong>${escapeHtml(inv.number)}</strong> · ${escapeHtml(inv.line_title)} · <strong>${escapeHtml(invAmount)}</strong></p>
<p><a href="${escapeHtml(invoiceLink)}" style="display:inline-block;margin:8px 0;padding:10px 16px;background:#f5f5f5;color:#090909;border-radius:8px;text-decoration:none;font-weight:600;">View invoice</a></p>
<p>Or pay from your project link:<br/><a href="${escapeHtml(link)}">${escapeHtml(link)}</a></p>`,
      sms: `${from}: invoice ${inv.number} for ${inv.line_title} (${invAmount}). ${invoiceLink}`,
      vars: vars(`Invoice ${inv.number}: ${invAmount}`),
    };
  }

  const title = input.milestone?.title ?? "the current milestone";
  return {
    subject: `Payment reminder — ${input.project.name}`,
    preview: amount
      ? `${amount} is waiting on ${title}. Open your project link to pay.`
      : `A payment is waiting on ${input.project.name}.`,
    htmlBody: `<p>This is a reminder from ${escapeHtml(from)} about <strong>${escapeHtml(input.project.name)}</strong>.</p>
<p><strong>${escapeHtml(title)}</strong>${amount ? ` — ${escapeHtml(amount)}` : ""} is still unpaid.</p>
<p>Open your project link to pay. You do not need an account.</p>
<p><a href="${escapeHtml(link)}">${escapeHtml(link)}</a></p>`,
    sms: `${from}: reminder to pay ${title}${amount ? ` (${amount})` : ""}. ${link}`,
    vars: vars(
      amount ? `Reminder to pay ${title} (${amount}).` : `Reminder to pay ${title}.`,
    ),
  };
}

const BUTTON_STYLE =
  "display:inline-block;margin:8px 0;padding:10px 16px;background:#f5f5f5;color:#090909;border-radius:8px;text-decoration:none;font-weight:600;";

/** Project overview for the "project created" email: description, dates, milestones. */
function projectCreatedHtml(input: NotifyInput, from: string, link: string): string {
  const { project } = input;
  const milestones = [...(input.milestones ?? [])].sort((a, b) => a.position - b.position);
  const total = milestones.reduce((sum, m) => sum + Number(m.amount), 0);
  const cell = "padding:10px 8px;border-top:1px solid #222;vertical-align:top;";

  const description = project.description?.trim()
    ? `<p style="margin:0 0 16px;white-space:pre-line;">${escapeHtml(project.description.trim())}</p>`
    : "";

  const dates =
    project.start_date || project.due_date
      ? `<p style="margin:0 0 16px;font-size:13px;color:#8a8a8a;">${
          project.start_date ? `Starts ${escapeHtml(formatDate(project.start_date))}` : ""
        }${project.start_date && project.due_date ? " · " : ""}${
          project.due_date ? `Due ${escapeHtml(formatDate(project.due_date))}` : ""
        }</p>`
      : "";

  const rows = milestones
    .map(
      (m) => `<tr>
  <td style="${cell}color:#5f5f5f;width:28px;">${formatPosition(m.position)}</td>
  <td style="${cell}">
    <span style="color:#f5f5f5;font-weight:600;">${escapeHtml(m.title)}</span>${
      m.description?.trim()
        ? `<br/><span style="font-size:13px;color:#8a8a8a;white-space:pre-line;">${escapeHtml(m.description.trim())}</span>`
        : ""
    }${
      m.due_date
        ? `<br/><span style="font-size:12px;color:#5f5f5f;">Due ${escapeHtml(formatDate(m.due_date))}</span>`
        : ""
    }
  </td>
  <td style="${cell}text-align:right;white-space:nowrap;color:#f5f5f5;">${
    Number(m.amount) > 0 ? escapeHtml(formatMoney(Number(m.amount), project.currency)) : "—"
  }</td>
</tr>`,
    )
    .join("");

  const table = milestones.length
    ? `<p style="margin:24px 0 4px;font-size:13px;font-weight:600;color:#f5f5f5;">Milestones</p>
<p style="margin:0 0 8px;font-size:13px;color:#8a8a8a;">You pay these one at a time, in order, as each is delivered.</p>
<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;font-size:14px;">
${rows}
<tr>
  <td style="${cell}"></td>
  <td style="${cell}font-weight:600;color:#f5f5f5;">Total</td>
  <td style="${cell}text-align:right;white-space:nowrap;font-weight:600;color:#f5f5f5;">${escapeHtml(formatMoney(total, project.currency))}</td>
</tr>
</table>`
    : "";

  return `<p>${escapeHtml(from)} created a project for you on Paymeify.</p>
<p style="margin:16px 0 8px;font-size:16px;color:#f5f5f5;"><strong>${escapeHtml(project.name)}</strong></p>
${description}${dates}${table}
<p style="margin-top:24px;">Open your project link to track progress and pay each milestone as it is delivered. You do not need an account.</p>
<p><a href="${escapeHtml(link)}" style="${BUTTON_STYLE}">Open project</a></p>
<p style="font-size:12px;color:#5f5f5f;word-break:break-all;">${escapeHtml(link)}</p>`;
}

function projectCreatedText(input: NotifyInput, link: string): string {
  const { project } = input;
  const from = senderName(input.profile);
  const milestones = [...(input.milestones ?? [])].sort((a, b) => a.position - b.position);
  const lines = [`${from} created a project for you on Paymeify: ${project.name}`, ""];
  if (project.description?.trim()) lines.push(project.description.trim(), "");
  if (milestones.length) {
    lines.push("Milestones (paid one at a time, in order):");
    for (const m of milestones) {
      const amount = Number(m.amount) > 0 ? formatMoney(Number(m.amount), project.currency) : "—";
      const due = m.due_date ? ` (due ${formatDate(m.due_date)})` : "";
      lines.push(`${formatPosition(m.position)}. ${m.title}: ${amount}${due}`);
    }
    const total = milestones.reduce((sum, m) => sum + Number(m.amount), 0);
    lines.push(`Total: ${formatMoney(total, project.currency)}`, "");
  }
  lines.push("Track progress and pay here (no account needed):", link);
  return lines.join("\n");
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function wrapHtml(subject: string, inner: string): string {
  return `<!doctype html>
<html><body style="margin:0;background:#090909;color:#f5f5f5;font-family:ui-sans-serif,system-ui,sans-serif;">
  <div style="max-width:560px;margin:0 auto;padding:32px 20px;">
    <p style="margin:0 0 24px;font-size:13px;letter-spacing:-0.02em;">Paymeify</p>
    <h1 style="margin:0 0 16px;font-size:20px;font-weight:600;line-height:1.3;">${escapeHtml(subject)}</h1>
    <div style="font-size:15px;line-height:1.6;color:#c8c8c8;">${inner}</div>
    <p style="margin:28px 0 0;font-size:12px;color:#5f5f5f;">Sent via Paymeify. Anyone with the link can view this project.</p>
  </div>
</body></html>`;
}

async function sendEmail(
  to: string | string[],
  subject: string,
  html: string,
  text: string,
): Promise<{ ok: boolean; error?: string }> {
  const key = resendApiKey();
  if (!key) return { ok: false, error: "RESEND_API_KEY is not set on this deployment (Vercel env)." };

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: resendFrom(),
      to: Array.isArray(to) ? to : [to],
      subject,
      html,
      text,
    }),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    console.error("Resend failed", response.status, detail);
    let message = `Resend rejected the email (${response.status}).`;
    try {
      const parsed = JSON.parse(detail) as { message?: string };
      if (parsed.message) message = parsed.message;
    } catch {
      /* keep fallback */
    }
    return { ok: false, error: message };
  }
  return { ok: true };
}

function msg91Mobile(e164: string): string {
  return e164.replace(/\D/g, "");
}

function msg91Error(detail: string, status: number): string {
  try {
    const parsed = JSON.parse(detail) as { message?: string; type?: string };
    if (parsed.message) return parsed.message;
  } catch {
    /* keep fallback */
  }
  if (detail.trim()) return detail.slice(0, 240);
  return `MSG91 rejected the SMS (${status}).`;
}

async function sendSms(
  to: string,
  body: string,
  vars: SmsVars,
): Promise<{ ok: boolean; error?: string }> {
  const missing = msg91MissingReason();
  const msg91 = msg91Config();
  if (!msg91 || missing) {
    return { ok: false, error: missing ?? "MSG91 is not configured." };
  }

  const mobiles = msg91Mobile(to);
  if (mobiles.length < 10 || mobiles.length > 15) {
    return { ok: false, error: "That client phone number is not valid." };
  }

  const headers = {
    authkey: msg91.authKey,
    "Content-Type": "application/json",
  };

  let response: Response;
  if (msg91.templateId) {
    response = await fetch("https://control.msg91.com/api/v5/flow/", {
      method: "POST",
      headers,
      body: JSON.stringify({
        template_id: msg91.templateId,
        flow_id: msg91.templateId,
        short_url: "0",
        ...(msg91.senderId ? { sender: msg91.senderId } : {}),
        recipients: [{ mobiles, ...vars }],
      }),
    });
  } else {
    response = await fetch("https://api.msg91.com/api/v2/sendsms", {
      method: "POST",
      headers,
      body: JSON.stringify({
        sender: msg91.senderId,
        route: "4",
        country: "0",
        sms: [{ message: body.slice(0, 1000), to: [mobiles] }],
      }),
    });
  }

  const detail = await response.text().catch(() => "");
  let type: string | undefined;
  try {
    type = (JSON.parse(detail) as { type?: string }).type;
  } catch {
    /* not JSON */
  }

  if (!response.ok || type === "error") {
    console.error("MSG91 failed", response.status, detail);
    return { ok: false, error: msg91Error(detail, response.status) };
  }
  return { ok: true };
}

async function logSend(
  db: Db,
  input: NotifyInput,
  channel: "email" | "sms",
  recipient: string,
): Promise<void> {
  const { error } = await db.from("client_notifications").insert({
    project_id: input.project.id,
    milestone_id: input.milestone?.id ?? null,
    kind: input.kind,
    channel,
    recipient,
  });
  if (error) console.error("Could not log client notification", error.message);
}

export async function recentlyReminded(
  db: Db,
  projectId: string,
  milestoneId: string,
  channel?: "email" | "sms",
): Promise<boolean> {
  const since = new Date(Date.now() - REMINDER_COOLDOWN_MS).toISOString();
  let query = db
    .from("client_notifications")
    .select("id")
    .eq("project_id", projectId)
    .eq("milestone_id", milestoneId)
    .eq("kind", "payment_reminder")
    .gte("sent_at", since);
  if (channel) query = query.eq("channel", channel);
  const { data } = await query.limit(1).maybeSingle();
  return Boolean(data);
}

/**
 * Emails and/or texts the client. Missing contact details or missing provider
 * keys skip that channel. Failures never throw — creating a project must still
 * succeed if Resend/MSG91 are down.
 */
export async function notifyClient(
  input: NotifyInput,
): Promise<{ email: boolean; sms: boolean; error?: string }> {
  const result: { email: boolean; sms: boolean; error?: string } = { email: false, sms: false };
  const emails = input.skipEmail ? [] : parseClientEmails(input.project.client_email);
  const email = emails.length ? emails.join(", ") : null;
  // Invoices are email-only.
  const phone =
    input.kind === "invoice_sent" || input.skipSms
      ? null
      : normalizePhone(input.project.client_phone);
  if (!email && !phone) return result;

  const message = copy(input);
  const html = wrapHtml(message.subject, message.htmlBody);
  const primaryLink =
    input.kind === "invoice_sent" && input.invoice
      ? invoicePublicUrl(input.project, input.invoice.number)
      : projectPortalUrl(input.project);
  const text =
    input.kind === "project_created"
      ? projectCreatedText(input, primaryLink)
      : `${message.preview}\n\n${primaryLink}`;

  if (email) {
    try {
      const mailed = await sendEmail(emails, message.subject, html, text);
      result.email = mailed.ok;
      if (mailed.ok) await logSend(input.db, input, "email", email);
      else if (mailed.error) result.error = mailed.error;
    } catch (error) {
      console.error("Email notify threw", error);
      result.error = "Email failed to send.";
    }
  }

  if (phone) {
    try {
      const sms = await sendSms(phone, message.sms, message.vars);
      result.sms = sms.ok;
      if (sms.ok) await logSend(input.db, input, "sms", phone);
      else result.error = sms.error;
    } catch (error) {
      console.error("SMS notify threw", error);
      result.error = "SMS failed to send.";
    }
  } else if (input.kind !== "invoice_sent" && !input.skipSms && input.project.client_phone) {
    result.error = "That client phone number is not valid.";
  }

  return result;
}

/**
 * Emails the freelancer when a client pays (gateway) or reports a UPI transfer.
 * Never throws — settlement must succeed even if Resend is down.
 */
export async function notifyFreelancerOfPayment(input: {
  toEmail: string | null | undefined;
  freelancerName: string;
  projectName: string;
  clientName: string;
  milestoneTitle: string;
  amount: number;
  currency: string;
  projectId: string;
  /**
   * Gateway settle vs UPI claim awaiting confirm. `duplicate` and `mismatch`
   * flag gateway money that arrived but could not settle the milestone.
   */
  kind: "settled" | "reported" | "duplicate" | "mismatch";
  source?: "razorpay" | "stripe" | "dodo" | "upi";
}): Promise<{ ok: boolean; error?: string }> {
  const to = input.toEmail?.trim();
  if (!to) return { ok: false, error: "Freelancer email missing." };
  if (!resendApiKey()) {
    return { ok: false, error: "RESEND_API_KEY is not set on this deployment." };
  }

  const amount = formatMoney(input.amount, input.currency);
  const dashboardUrl = `${appUrl()}/projects/${input.projectId}`;
  const name = input.freelancerName.trim() || "there";

  if (input.kind === "duplicate" || input.kind === "mismatch") {
    return emailPaymentIssue(to, { ...input, kind: input.kind }, amount, dashboardUrl, name);
  }

  const settled = input.kind === "settled";
  const via =
    input.source === "razorpay"
      ? " via Razorpay"
      : input.source === "stripe"
        ? " via Stripe"
        : input.source === "dodo"
          ? " via Dodo Payments"
          : input.source === "upi"
            ? " (UPI)"
            : "";

  const subject = settled
    ? `Payment received · ${amount} · ${input.projectName}`
    : `Client reported payment · ${amount} · ${input.projectName}`;

  const htmlBody = settled
    ? `<p>Hi ${escapeHtml(name)},</p>
<p><strong>${escapeHtml(input.clientName)}</strong> paid <strong>${escapeHtml(amount)}</strong> for <strong>${escapeHtml(input.milestoneTitle)}</strong> on <strong>${escapeHtml(input.projectName)}</strong>${via}.</p>
<p>The milestone is marked paid in Paymeify.</p>
<p><a href="${escapeHtml(dashboardUrl)}" style="display:inline-block;margin:8px 0;padding:10px 16px;background:#f5f5f5;color:#090909;border-radius:8px;text-decoration:none;font-weight:600;">Open project</a></p>`
    : `<p>Hi ${escapeHtml(name)},</p>
<p><strong>${escapeHtml(input.clientName)}</strong> reported a UPI payment of <strong>${escapeHtml(amount)}</strong> for <strong>${escapeHtml(input.milestoneTitle)}</strong> on <strong>${escapeHtml(input.projectName)}</strong>.</p>
<p>Check your bank, then confirm the payment in Paymeify so the milestone updates.</p>
<p><a href="${escapeHtml(dashboardUrl)}" style="display:inline-block;margin:8px 0;padding:10px 16px;background:#f5f5f5;color:#090909;border-radius:8px;text-decoration:none;font-weight:600;">Confirm payment</a></p>`;

  const text = settled
    ? `${input.clientName} paid ${amount} for ${input.milestoneTitle} on ${input.projectName}${via}.\n\n${dashboardUrl}`
    : `${input.clientName} reported a UPI payment of ${amount} for ${input.milestoneTitle} on ${input.projectName}. Confirm in Paymeify:\n\n${dashboardUrl}`;

  try {
    const mailed = await sendEmail(to, subject, wrapHtml(subject, htmlBody), text);
    return mailed;
  } catch (error) {
    console.error("Freelancer payment email threw", error);
    return { ok: false, error: "Email failed to send." };
  }
}

const GATEWAY_NAMES: Record<string, string> = {
  razorpay: "Razorpay",
  stripe: "Stripe",
  dodo: "Dodo Payments",
};

async function emailPaymentIssue(
  to: string,
  input: {
    projectName: string;
    clientName: string;
    milestoneTitle: string;
    kind: "duplicate" | "mismatch";
    source?: string;
  },
  amount: string,
  dashboardUrl: string,
  name: string,
): Promise<{ ok: boolean; error?: string }> {
  const gateway = GATEWAY_NAMES[input.source ?? ""] ?? "payment gateway";
  const subject = `Action needed · ${amount} payment · ${input.projectName}`;
  const detail =
    input.kind === "duplicate"
      ? `${input.milestoneTitle} was already paid, so this looks like a duplicate payment. You may want to refund it from your ${gateway} dashboard.`
      : `The amount or currency doesn't match ${input.milestoneTitle}, so the milestone was not marked paid. Check the payment in your ${gateway} dashboard, then confirm or refund it.`;

  const htmlBody = `<p>Hi ${escapeHtml(name)},</p>
<p><strong>${escapeHtml(input.clientName)}</strong> paid <strong>${escapeHtml(amount)}</strong> on <strong>${escapeHtml(input.projectName)}</strong>.</p>
<p>${escapeHtml(detail)}</p>
<p><a href="${escapeHtml(dashboardUrl)}" style="display:inline-block;margin:8px 0;padding:10px 16px;background:#f5f5f5;color:#090909;border-radius:8px;text-decoration:none;font-weight:600;">Open project</a></p>`;
  const text = `${input.clientName} paid ${amount} on ${input.projectName}. ${detail}\n\n${dashboardUrl}`;

  try {
    return await sendEmail(to, subject, wrapHtml(subject, htmlBody), text);
  } catch (error) {
    console.error("Freelancer payment issue email threw", error);
    return { ok: false, error: "Email failed to send." };
  }
}

export function isCronAuthorized(request: Request): boolean {
  const secret = cronSecret();
  if (!secret) return false;
  const header = request.headers.get("authorization");
  return header === `Bearer ${secret}`;
}
