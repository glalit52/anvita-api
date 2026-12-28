/**
 * Workspace deletion markers, kept dependency-free so the auth plugin can import them without
 * pulling in billing and the rest of the lifecycle service.
 */

/** Days between an owner asking to delete a workspace and the data being purged. */
export const DELETION_GRACE_DAYS = 7;

/** `workspaces.status_reason` for deletions an owner asked for (and may cancel); staff deletions use free text. */
export const OWNER_DELETION_REASON = "Requested by a workspace owner";

/** The last member deleted their account: nobody is left to cancel, so only platform staff can restore it. */
export const ACCOUNT_DELETION_REASON = "The only member deleted their account";

export const ownerRequestedDeletion = (status: string, reason: string | null | undefined) => status === "pending_deletion" && reason === OWNER_DELETION_REASON;
