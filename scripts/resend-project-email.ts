/**
 * Re-sends the "project created" email (description + milestones) to every
 * client email on a project. Uses the same template as the app.
 *
 *   npx tsx --env-file=.env.local scripts/resend-project-email.ts            # list projects
 *   npx tsx --env-file=.env.local scripts/resend-project-email.ts <project-id> # send
 *
 * Needs SUPABASE_SERVICE_ROLE_KEY and RESEND_API_KEY. Links point at
 * NEXT_PUBLIC_APP_URL, so set it to the live site (override with APP_URL=...).
 */
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { notifyClient } from "@/lib/notify";
import { parseClientEmails } from "@/lib/emails";

async function main() {
  if (process.env.APP_URL) process.env.NEXT_PUBLIC_APP_URL = process.env.APP_URL;
  const db = createSupabaseAdminClient();
  const projectId = process.argv[2];

  if (!projectId) {
    const { data, error } = await db
      .from("projects")
      .select("id, name, client_name, client_email, created_at")
      .order("created_at", { ascending: false })
      .limit(20);
    if (error) throw error;
    for (const p of data ?? []) {
      const count = parseClientEmails(p.client_email).length;
      console.log(`${p.id}  ${p.name}  (client: ${p.client_name}, ${count} email${count === 1 ? "" : "s"})`);
    }
    return;
  }

  const { data: project, error } = await db.from("projects").select("*").eq("id", projectId).single();
  if (error || !project) throw new Error(`Project ${projectId} not found.`);

  const [{ data: profile }, { data: milestones }] = await Promise.all([
    db.from("profiles").select("name, business_name").eq("user_id", project.user_id).single(),
    db.from("milestones").select("*").eq("project_id", project.id).order("position"),
  ]);
  if (!profile) throw new Error("Freelancer profile not found.");

  const recipients = parseClientEmails(project.client_email);
  if (!recipients.length) throw new Error("This project has no client email.");

  const result = await notifyClient({
    db,
    project,
    profile,
    kind: "project_created",
    milestones: milestones ?? [],
    skipSms: true,
  });

  if (result.email) console.log(`Sent "${project.name}" to ${recipients.length} recipient(s).`);
  else throw new Error(result.error ?? "Email was not sent.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
