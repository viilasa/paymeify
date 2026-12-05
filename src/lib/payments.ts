import { AppError } from "@/lib/action-result";
import { primaryClientEmail } from "@/lib/emails";
import { appUrl } from "@/lib/env";
import { markInvoicePaidForMilestone, reopenInvoiceForMilestone } from "@/lib/invoices";
import {
  gatewayForCheckout,
  loadOwnerCredentials,
  resolveOwnerGateway,
} from "@/lib/payments/connections";
import { cancelCheckout, createCheckout } from "@/lib/payments/providers";
import { findCurrentMilestone } from "@/lib/progress";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import type { Milestone, Project } from "@/lib/supabase/types";

export interface PaymentLinkResult {
  url: string;
  id: string;
  /** True when an existing link was reused rather than a new one created. */
  reused: boolean;
}

/**
 * Returns a payable gateway checkout for a milestone, creating one only if the
 * milestone does not already have a live link.
 *
 * Runs with the service role: milestone payment columns are gateway-owned and
 * blocked for the `authenticated` role at the database level. Callers are
 * responsible for authorising the request before calling this.
 */
export async function ensureMilestonePaymentLink(
  projectId: string,
  milestoneId: string,
): Promise<PaymentLinkResult> {
  const admin = createSupabaseAdminClient();

  const { data: milestone, error } = await admin
    .from("milestones")
    .select("*")
    .eq("id", milestoneId)
    .eq("project_id", projectId)
    .maybeSingle();

  if (error) throw new AppError("Could not load that milestone.");
  if (!milestone) throw new AppError("That milestone no longer exists.");

  if (milestone.payment_status === "paid") {
    throw new AppError("This milestone has already been paid.");
  }

  // A failed checkout (e.g. an amount mismatch) may already have taken money,
  // so never hand it out again: release it and issue a fresh one.
  if (milestone.payment_link_id && milestone.payment_status === "failed") {
    await releaseMilestonePaymentLink(milestone.id);
    milestone.payment_link_id = null;
    milestone.payment_link_url = null;
  }

  if (milestone.payment_link_id && milestone.payment_link_url) {
    if (milestone.payment_status === "unpaid") {
      await admin
        .from("milestones")
        .update({ payment_status: "pending" })
        .eq("id", milestone.id)
        .neq("payment_status", "paid");
    }
    return { url: milestone.payment_link_url, id: milestone.payment_link_id, reused: true };
  }

  if (!(Number(milestone.amount) > 0)) {
    throw new AppError("Set an amount above zero before creating a payment.");
  }

  const { data: project } = await admin
    .from("projects")
    .select("*")
    .eq("id", projectId)
    .maybeSingle();

  if (!project) throw new AppError("That project no longer exists.");

  const gateway = await resolveOwnerGateway(project.user_id, project.currency);
  if (!gateway) {
    throw new AppError(
      project.currency === "INR"
        ? "Connect Razorpay or Dodo Payments in Settings to take automatic payments."
        : "Connect Stripe or Dodo Payments in Settings to take automatic payments.",
    );
  }
  const { provider, credentials } = gateway;

  const created = await createCheckout(provider, credentials, {
    amount: Number(milestone.amount),
    currency: project.currency,
    description: `${project.name} — ${milestone.title}`,
    projectId: project.id,
    milestoneId: milestone.id,
    customerName: project.client_name,
    customerEmail: primaryClientEmail(project.client_email),
    callbackUrl: `${appUrl()}/p/${project.public_token}?paid=${milestone.position}`,
    cancelUrl: `${appUrl()}/p/${project.public_token}`,
  });

  // Claim the milestone only if no other request got there first.
  const { data: claimed } = await admin
    .from("milestones")
    .update({
      payment_link_id: created.id,
      payment_link_url: created.url,
      payment_status: "pending",
    })
    .eq("id", milestone.id)
    .is("payment_link_id", null)
    .select("payment_link_id, payment_link_url")
    .maybeSingle();

  if (!claimed) {
    // Someone else won the race. Discard ours and use theirs.
    await cancelCheckout(provider, credentials, created.id, { productId: created.productId });
    const { data: current } = await admin
      .from("milestones")
      .select("payment_link_id, payment_link_url")
      .eq("id", milestone.id)
      .single();

    if (!current?.payment_link_id || !current.payment_link_url) {
      throw new AppError("Could not create a payment link. Try again.");
    }
    return { url: current.payment_link_url, id: current.payment_link_id, reused: true };
  }

  const { error: ledgerError } = await admin.from("payments").insert({
    project_id: project.id,
    milestone_id: milestone.id,
    amount: Number(milestone.amount),
    currency: project.currency,
    gateway: created.provider,
    gateway_payment_link_id: created.id,
    status: "created",
  });
  // The checkout still works without this row (gatewayForCheckout falls back
  // to the id's shape), so log loudly rather than failing the client.
  if (ledgerError) {
    console.error("payments ledger insert failed for checkout", created.id, ledgerError);
  }

  return { url: created.url, id: created.id, reused: false };
}

/** Clears a milestone's link so a fresh one can be issued. */
export async function releaseMilestonePaymentLink(milestoneId: string): Promise<void> {
  const admin = createSupabaseAdminClient();

  const { data: milestone } = await admin
    .from("milestones")
    .select("payment_link_id, payment_status, project_id")
    .eq("id", milestoneId)
    .maybeSingle();

  if (!milestone?.payment_link_id) return;
  if (milestone.payment_status === "paid") {
    throw new AppError("This milestone has already been paid.");
  }

  const { data: project } = await admin
    .from("projects")
    .select("user_id, currency")
    .eq("id", milestone.project_id)
    .maybeSingle();

  const provider = await gatewayForCheckout(milestone.payment_link_id);
  if (project && provider) {
    const credentials = await loadOwnerCredentials(project.user_id, provider);
    if (credentials) {
      await cancelCheckout(provider, credentials, milestone.payment_link_id);
    }
  }

  await admin
    .from("milestones")
    .update({ payment_link_id: null, payment_link_url: null, payment_status: "unpaid" })
    .eq("id", milestoneId);

  await admin
    .from("payments")
    .update({ status: "cancelled" })
    .eq("gateway_payment_link_id", milestone.payment_link_id)
    .eq("status", "created");
}

/**
 * Marks a milestone paid because the freelancer confirmed the money arrived.
 *
 * Settlement paths that may set payment_status = paid:
 * 1. Verified Razorpay/Stripe/Dodo webhook (settleGatewayPaid)
 * 2. Reconcile cron after provider fetch (settleGatewayPaid)
 * 3. This manual confirm (UPI / off-gateway)
 *
 * Client redirects and “I have paid” never mark paid.
 */
export async function settleMilestoneManually(
  projectId: string,
  milestoneId: string,
): Promise<void> {
  const supabase = await createSupabaseServerClient();

  const { data: milestone, error } = await supabase
    .from("milestones")
    .select("*")
    .eq("id", milestoneId)
    .eq("project_id", projectId)
    .maybeSingle();

  if (error) throw new AppError("Could not load that milestone.");
  if (!milestone) throw new AppError("That milestone no longer exists.");
  if (milestone.payment_status === "paid") {
    throw new AppError("This milestone is already marked paid.");
  }

  // The freelancer is the authority on money that arrived off-gateway, so an
  // open checkout is released (and voided at the gateway) rather than blocking.
  if (milestone.payment_link_id) {
    await releaseMilestonePaymentLink(milestone.id);
  }

  const { data: project } = await supabase
    .from("projects")
    .select("currency")
    .eq("id", projectId)
    .maybeSingle();

  const paidAt = new Date().toISOString();

  // Milestone first: the guard trigger may refuse it, and nothing must be
  // written to the ledger if it does.
  const { error: updateError } = await supabase
    .from("milestones")
    .update({ payment_status: "paid", paid_at: paidAt, status: "completed" })
    .eq("id", milestone.id);

  if (updateError) {
    throw new AppError(updateError.message || "Could not mark the milestone paid.");
  }

  // Promote the client's own report if there is one, so the ledger keeps the
  // reference number they gave us instead of growing a second row.
  const { data: claimed, error: claimError } = await supabase
    .from("payments")
    .update({ status: "captured", paid_at: paidAt })
    .eq("milestone_id", milestone.id)
    .eq("gateway", "upi")
    .eq("status", "pending")
    .select("id");

  if (claimError) console.error("Could not promote UPI report", claimError.message);

  if (!claimed?.length) {
    const { error: insertError } = await supabase.from("payments").insert({
      project_id: projectId,
      milestone_id: milestone.id,
      amount: Number(milestone.amount),
      currency: project?.currency ?? "INR",
      gateway: "manual",
      status: "captured",
      paid_at: paidAt,
    });
    if (insertError) console.error("Could not record manual payment", insertError.message);
  }

  await markInvoicePaidForMilestone(supabase, milestone.id, paidAt);
}

/**
 * Undoes a manual settlement, for when the freelancer confirmed too early.
 *
 * Only touches off-gateway payment rows: a Razorpay payment is the gateway's
 * fact to state, not something to reverse from here. Delivery `status` is left
 * alone because the work being finished is independent of the money arriving.
 */
export async function reopenMilestone(
  projectId: string,
  milestoneId: string,
): Promise<void> {
  const supabase = await createSupabaseServerClient();

  const { data: milestone } = await supabase
    .from("milestones")
    .select("id, payment_status")
    .eq("id", milestoneId)
    .eq("project_id", projectId)
    .maybeSingle();

  if (!milestone) throw new AppError("That milestone no longer exists.");

  const { data: gatewayPayments } = await supabase
    .from("payments")
    .select("id")
    .eq("milestone_id", milestone.id)
    .in("gateway", ["razorpay", "stripe", "dodo"])
    .eq("status", "captured")
    .limit(1);

  if (gatewayPayments?.length) {
    throw new AppError(
      "This milestone was paid through a payment gateway, so it cannot be reopened here.",
    );
  }

  await supabase
    .from("payments")
    .update({ status: "cancelled" })
    .eq("milestone_id", milestone.id)
    .in("gateway", ["upi", "manual"])
    .in("status", ["pending", "captured"]);

  const { error } = await supabase
    .from("milestones")
    .update({ payment_status: "unpaid", paid_at: null })
    .eq("id", milestone.id);

  if (error) throw new AppError(error.message || "Could not reopen the milestone.");

  await reopenInvoiceForMilestone(supabase, milestone.id);
}

/**
 * Before a milestone disappears: void its open checkout so a late payment
 * can't land on nothing, and drop any UPI report waiting on it.
 */
export async function releaseMilestoneForDelete(milestone: Pick<Milestone, "id" | "payment_link_id">) {
  if (milestone.payment_link_id) await releaseMilestonePaymentLink(milestone.id);

  const supabase = await createSupabaseServerClient();
  await supabase
    .from("payments")
    .update({ status: "cancelled" })
    .eq("milestone_id", milestone.id)
    .eq("gateway", "upi")
    .eq("status", "pending");
}

/**
 * The milestone a client is allowed to pay: the lowest-positioned unpaid one.
 * Paying out of order is rejected so the portal and the ledger stay in step.
 */
export function assertPayableMilestone(
  milestones: Pick<Milestone, "position" | "payment_status" | "amount">[],
  position: number,
): void {
  const next = findCurrentMilestone(milestones);

  if (!next) throw new AppError("Every milestone on this project is already paid.");
  if (next.position !== position) {
    throw new AppError("Milestones are paid in order. This one is not due yet.");
  }
}

export function projectPortalUrl(project: Pick<Project, "public_token">): string {
  return `${appUrl()}/p/${project.public_token}`;
}
