"use server";

import { revalidatePath } from "next/cache";
import { AdminRole, AdminStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { readSessionToken, requirePermission } from "@/lib/admin/auth";
import { hashPassword, MAX_ADMIN_PASSWORD_LEN } from "@/lib/admin/password";
import { updateAdminUserRevokingSessions } from "@/lib/admin/password-reset";
import { audit } from "@/lib/admin/audit";

export type UpdateUserResult =
  | { status: "success"; message: string }
  | { status: "error"; message: string };

export async function updateUser(formData: FormData): Promise<UpdateUserResult> {
  const admin = await requirePermission("users.manage");

  const id = String(formData.get("id") ?? "").trim();
  const name = String(formData.get("name") ?? "").trim();
  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  const password = String(formData.get("password") ?? "");
  const role = String(formData.get("role") ?? "") as AdminRole;
  const status = String(formData.get("status") ?? "") as AdminStatus;

  if (!id || !name || !email || !role || !status) {
    return { status: "error", message: "Tous les champs obligatoires doivent être remplis." };
  }

  const validRoles = Object.values(AdminRole);
  if (!validRoles.includes(role)) {
    return { status: "error", message: "Rôle invalide." };
  }

  const validStatuses = Object.values(AdminStatus);
  if (!validStatuses.includes(status)) {
    return { status: "error", message: "Statut invalide." };
  }

  // Prevent self-deactivation or self-role-change
  if (id === admin.user.id) {
    if (status !== admin.user.status) {
      return { status: "error", message: "Vous ne pouvez pas modifier votre propre statut." };
    }
    if (role !== admin.user.role) {
      return { status: "error", message: "Vous ne pouvez pas modifier votre propre rôle." };
    }
  }

  const existing = await prisma.adminUser.findUnique({ where: { id } });
  if (!existing) {
    return { status: "error", message: "Utilisateur introuvable." };
  }

  // Check email uniqueness if changed
  if (email !== existing.email) {
    const emailTaken = await prisma.adminUser.findUnique({ where: { email } });
    if (emailTaken) {
      return { status: "error", message: "Un compte avec cet email existe déjà." };
    }
  }

  const updateData: Record<string, unknown> = { name, email, role, status };

  if (password.length > 0) {
    if (password.length < 6) {
      return { status: "error", message: "Le mot de passe doit contenir au moins 6 caractères." };
    }
    if (password.length > MAX_ADMIN_PASSWORD_LEN) {
      return { status: "error", message: "Mot de passe trop long." };
    }
    updateData.passwordHash = hashPassword(password);
  }

  // A password reset must also end the account's existing sessions —
  // otherwise a stolen session survives the reset that was meant to
  // evict it. Update + revocation are ONE transaction (errors propagate,
  // so a failed revocation can never be reported as success). The acting
  // admin's own current session is kept when they edit their own row.
  const passwordChanged = password.length > 0;
  let sessionsRevoked = 0;
  if (passwordChanged) {
    sessionsRevoked = await updateAdminUserRevokingSessions(
      id,
      updateData,
      await readSessionToken()
    );
  } else {
    await prisma.adminUser.update({ where: { id }, data: updateData });
  }

  await audit({
    userId: admin.user.id,
    action: "user.update",
    entity: "AdminUser",
    entityId: id,
    meta: { name, email, role, status, passwordChanged, sessionsRevoked },
  });

  revalidatePath("/admin/(protected)/users");
  return { status: "success", message: "Compte mis à jour." };
}