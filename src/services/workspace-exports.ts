import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { workspaceExports, workspaces } from "../db/schema.js";
import { audit } from "./audit.js";
import { sendEmail } from "./email.js";
import { exportWorkspace } from "./lifecycle.js";

/**
 * Exports Anvita staff request for a client (POST /v1/internal/ops/tenants/:id/exports). The job
 * builds the same JSON as Settings → Export (no credentials, secrets or tokens) and emails it to
 * the workspace owner as an attachment. Nothing exported is stored: only the outcome.
 */

export const EXPORT_JOB = "workspace.export";
export const EXPORT_ATTEMPTS = 3;
/** Email providers cap attachments (Resend: 40 MB per message, after base64). */
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export type WorkspaceExport = typeof workspaceExports.$inferSelect;

export const serializeExport = (e: WorkspaceExport) => ({ id: e.id, requestedBy: e.requestedBy, requestedAt: e.requestedAt.toISOString(), status: e.status, deliveredTo: e.deliveredTo });

const fail = async (id: string, error: string) => {
  await db.update(workspaceExports).set({ status: "failed", error: error.slice(0, 500), completedAt: new Date() }).where(eq(workspaceExports.id, id));
};

export async function runWorkspaceExport(exportId: string, attempt: number): Promise<void> {
  const [e] = await db.select().from(workspaceExports).where(eq(workspaceExports.id, exportId));
  if (!e || e.status === "delivered" || e.status === "failed") return;
  try {
    const [ws] = await db.select({ name: workspaces.name, slug: workspaces.slug }).from(workspaces).where(eq(workspaces.id, e.workspaceId));
    if (!ws) {
      await fail(e.id, "The workspace no longer exists");
      return;
    }
    const data = await exportWorkspace(e.workspaceId, { name: e.requestedBy, email: e.requestedByEmail });
    const json = Buffer.from(JSON.stringify(data, null, 2), "utf8");
    await db.update(workspaceExports).set({ status: "ready", bytes: json.length, error: null, completedAt: new Date() }).where(eq(workspaceExports.id, e.id));
    if (json.length > MAX_ATTACHMENT_BYTES) {
      await fail(e.id, `The export is ${Math.ceil(json.length / 1048576)} MB, too large to email; the owner can download it from Settings → Export`);
      return;
    }
    const file = `medha-${ws.slug}-${data.exportedAt.slice(0, 10)}.json`;
    const sent = await sendEmail({
      to: e.deliveredTo,
      subject: `Your ${ws.name} data export from Medha`,
      text: `Hello,\n\nMedha support exported the data of your workspace “${ws.name}” (${e.reason}). It's attached as ${file}: chats, Workers, knowledge, members, policies, runs and the audit log. Credentials, secrets and tokens are never included.\n\nIf you didn't expect this, reply to this email.\n\nMedha`,
      attachments: [{ filename: file, content: json.toString("base64"), contentType: "application/json" }],
    });
    if (!sent) {
      // Built, but this server can't send email: it stays "ready" and isn't retried.
      await db.update(workspaceExports).set({ error: "Email delivery isn't configured on the client API (RESEND_API_KEY), so the export wasn't sent" }).where(eq(workspaceExports.id, e.id));
      return;
    }
    await db.update(workspaceExports).set({ status: "delivered", deliveredAt: new Date(), error: null }).where(eq(workspaceExports.id, e.id));
    await audit({ workspaceId: e.workspaceId, actor: e.requestedBy, actorType: "system", action: "workspace.exported", target: `Emailed to ${e.deliveredTo} · ${data.threads.length} chats, ${data.workers.length} Workers, ${data.members.length} members` });
  } catch (err) {
    if (attempt >= EXPORT_ATTEMPTS) await fail(e.id, err instanceof Error ? err.message : String(err));
    throw err;
  }
}
