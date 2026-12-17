"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { prisma } from "@/lib/db";
import {
  readSessionToken,
  requireAdmin,
  revokeOtherAdminSessions
} from "@/lib/admin/auth";
import { hashPassword, MAX_ADMIN_PASSWORD_LEN, verifyPassword } from "@/lib/admin/password";
import { audit } from "@/lib/admin/audit";
import {
  ADMIN_REAUTH_FAILS_PER_ACTOR,
  THROTTLED_MESSAGE,
  adminReauthKey,
  isBlocked,
  record,
  reset
} from "@/lib/rate-limit";

// Self-service admin account settings. Authorization here is deliberately
// `requireAdmin()` and NOT `requirePermission(...)`: every authenticated
// admin can manage their OWN account regardless of role — but a caller can
// only ever mutate their own row. Nothing in this file accepts a target
// user id; both actions read `admin.user.id` from the session.
//
// Never touches `role`, `status`, or any relation. Those remain gated by
// `users.manage` in app/actions/update-user.ts.
//
// Never returns `passwordHash` or any other sensitive field to the client.

export type AccountActionState =
  | { status: "idle" }
  | { status: "success"; message: string }
  | { status: "error"; message: string; fieldErrors?: Record<string, string> };

const IDLE: AccountActionState = { status: "idle" };
const MIN_PASSWORD_LEN = 6; // matches lib/admin/password + existing user-management actions

const profileSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Le nom est requis.")
    .max(120, "Le nom est trop long."),
  email: z
    .string()
    .trim()
    .toLowerCase()
    .email("Adresse email invalide.")
    .max(254, "Adresse email trop longue.")
});

const passwordSchema = z
  .object({
    currentPassword: z
      .string()
      .min(1, "Mot de passe actuel requis.")
      .max(MAX_ADMIN_PASSWORD_LEN, "Mot de passe trop long."),
    newPassword: z
      .string()
      .min(MIN_PASSWORD_LEN, `Le nouveau mot de passe doit contenir au moins ${MIN_PASSWORD_LEN} caractères.`)
      .max(200, "Mot de passe trop long."),
    confirmPassword: z.string()
  })
  .refine((v) => v.newPassword === v.confirmPassword, {
    path: ["confirmPassword"],
    message: "La confirmation ne correspond pas au nouveau mot de passe."
  })
  .refine((v) => v.newPassword !== v.currentPassword, {
    path: ["newPassword"],
    message: "Le nouveau mot de passe doit être différent de l’ancien."
  });

function fieldErrorsOf(
  err: z.ZodError
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const issue of err.issues) {
    const key = issue.path.map(String).join(".");
    if (key && !out[key]) out[key] = issue.message;
  }
  return out;
}

export async function updateProfileAction(
  _prev: AccountActionState,
  formData: FormData
): Promise<AccountActionState> {
  const admin = await requireAdmin();

  const parsed = profileSchema.safeParse({
    name: formData.get("name"),
    email: formData.get("email")
  });
  if (!parsed.success) {
    return {
      status: "error",
      message: "Vérifiez les informations saisies.",
      fieldErrors: fieldErrorsOf(parsed.error)
    };
  }

  const { name, email } = parsed.data;

  // Uniqueness check only if the email is actually changing — a self-update
  // that keeps the same email must not report "already in use".
  if (email !== admin.user.email) {
    const taken = await prisma.adminUser.findUnique({
      where: { email },
      select: { id: true }
    });
    if (taken && taken.id !== admin.user.id) {
      return {
        status: "error",
        message: "Cette adresse email est déjà utilisée par un autre compte.",
        fieldErrors: { email: "Adresse email déjà utilisée." }
      };
    }
  }

  const noChanges =
    name === admin.user.name && email === admin.user.email;
  if (noChanges) {
    return { status: "success", message: "Aucune modification à enregistrer." };
  }

  try {
    await prisma.adminUser.update({
      where: { id: admin.user.id },
      data: { name, email }
    });
  } catch (err) {
    // Unique-index race — another admin took the address between our check
    // and our update.
    if ((err as { code?: string }).code === "P2002") {
      return {
        status: "error",
        message: "Cette adresse email est déjà utilisée par un autre compte.",
        fieldErrors: { email: "Adresse email déjà utilisée." }
      };
    }
    // Any other DB failure: log server-side, surface a generic message to
    // the browser. Never rethrow a raw Prisma error into the client stream.
    // eslint-disable-next-line no-console
    console.warn(
      "[account.profile.update] unexpected DB error",
      err instanceof Error ? err.name : "unknown"
    );
    return { status: "error", message: "Erreur inattendue. Veuillez réessayer." };
  }

  await audit({
    userId: admin.user.id,
    action: "account.profile.update",
    entity: "AdminUser",
    entityId: admin.user.id,
    meta: {
      emailChanged: email !== admin.user.email,
      nameChanged: name !== admin.user.name
    }
  });

  revalidatePath("/admin/settings/account");
  return { status: "success", message: "Profil mis à jour." };
}

export async function changePasswordAction(
  _prev: AccountActionState,
  formData: FormData
): Promise<AccountActionState> {
  const admin = await requireAdmin();

  const parsed = passwordSchema.safeParse({
    currentPassword: formData.get("currentPassword"),
    newPassword: formData.get("newPassword"),
    confirmPassword: formData.get("confirmPassword")
  });
  if (!parsed.success) {
    return {
      status: "error",
      message: "Vérifiez les informations saisies.",
      fieldErrors: fieldErrorsOf(parsed.error)
    };
  }

  const { currentPassword, newPassword } = parsed.data;

  // Re-fetch the hash rather than trusting the session-attached user
  // (session objects can be stale; hash rotation elsewhere shouldn't
  // race this action).
  const row = await prisma.adminUser.findUnique({
    where: { id: admin.user.id },
    select: { passwordHash: true }
  });
  if (!row) {
    // Session referenced a deleted admin — treat as unauthenticated.
    return {
      status: "error",
      message: "Session invalide. Reconnectez-vous."
    };
  }
  // Shared per-admin re-auth throttle (same bucket as the restore
  // re-auth), checked before scrypt.
  const reauthKey = adminReauthKey(admin.user.id);
  if (isBlocked(reauthKey, ADMIN_REAUTH_FAILS_PER_ACTOR)) {
    await audit({
      userId: admin.user.id,
      action: "account.password.change.failed",
      entity: "AdminUser",
      entityId: admin.user.id,
      meta: { reason: "rate_limited" }
    });
    return { status: "error", message: THROTTLED_MESSAGE };
  }
  if (!verifyPassword(currentPassword, row.passwordHash)) {
    record(reauthKey);
    // Do NOT reveal via field-level error whether the account exists.
    // Log the failure so brute-force attempts are auditable.
    await audit({
      userId: admin.user.id,
      action: "account.password.change.failed",
      entity: "AdminUser",
      entityId: admin.user.id,
      meta: { reason: "invalid_current_password" }
    });
    return {
      status: "error",
      message: "Mot de passe actuel incorrect.",
      fieldErrors: { currentPassword: "Mot de passe actuel incorrect." }
    };
  }

  reset(reauthKey);

  await prisma.adminUser.update({
    where: { id: admin.user.id },
    data: { passwordHash: hashPassword(newPassword) }
  });

  // Revoke every OTHER active session for this admin — if their cookie was
  // stolen or they left a shared workstation logged in, changing the
  // password must lock those sessions out. Keeps THIS request's session
  // alive so the actor's own tab stays authenticated.
  const currentToken = await readSessionToken();
  // The password is already changed, so a revocation failure does not
  // fail the request — but it is audited and the user is told, because
  // "change my password" is how admins expect to evict an intruder.
  let revoked: number | null;
  try {
    revoked = await revokeOtherAdminSessions(admin.user.id, currentToken);
  } catch {
    revoked = null;
    await audit({
      userId: admin.user.id,
      action: "account.sessions.revoke_others.failure",
      entity: "AdminUser",
      entityId: admin.user.id,
      meta: { reason: "database_error", trigger: "password_change" }
    });
  }

  await audit({
    userId: admin.user.id,
    action: "account.password.change",
    entity: "AdminUser",
    entityId: admin.user.id,
    // Session-count is not sensitive; the raw tokens never leave auth.ts.
    meta: { otherSessionsRevoked: revoked, sessionRevocationFailed: revoked === null }
  });

  revalidatePath("/admin/settings/account");
  return {
    status: "success",
    message:
      revoked === null
        ? "Mot de passe mis à jour, mais les autres sessions n’ont pas pu être déconnectées — utilisez « Déconnecter les autres sessions »."
        : "Mot de passe mis à jour."
  };
}

/**
 * Sign out every OTHER session of the current admin.
 *
 * Deliberately needs no password: it requires a valid current session,
 * only ever deletes sessions of the caller's OWN account, and never the
 * current one. This is the escape hatch for a hijacked session that keeps
 * the shared per-admin re-auth bucket full (which would otherwise throttle
 * the password-change path, the only other self-service revocation).
 */
export async function signOutOtherSessionsAction(): Promise<AccountActionState> {
  const admin = await requireAdmin();
  const currentToken = await readSessionToken();
  if (!currentToken) {
    // Never fall through to `revokeOtherAdminSessions(id, null)`, which
    // would delete every session including this one.
    return { status: "error", message: "Session introuvable — reconnectez-vous." };
  }
  let revoked: number;
  try {
    revoked = await revokeOtherAdminSessions(admin.user.id, currentToken);
  } catch {
    // This is an incident-response control: never report success when
    // the other sessions may still be valid.
    await audit({
      userId: admin.user.id,
      action: "account.sessions.revoke_others.failure",
      entity: "AdminUser",
      entityId: admin.user.id,
      meta: { reason: "database_error" }
    });
    return {
      status: "error",
      message: "Échec de la déconnexion des autres sessions — réessayez."
    };
  }
  await audit({
    userId: admin.user.id,
    action: "account.sessions.revoke_others",
    entity: "AdminUser",
    entityId: admin.user.id,
    meta: { otherSessionsRevoked: revoked }
  });
  revalidatePath("/admin/settings/account");
  return {
    status: "success",
    message:
      revoked === 0
        ? "Aucune autre session active."
        : `${revoked} autre(s) session(s) déconnectée(s).`
  };
}

// NOTE: a "use server" file may only export async functions, so the initial
// state constant is NOT exported (the client form defines its own IDLE).
