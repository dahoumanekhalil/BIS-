"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { requirePermission } from "@/lib/admin/auth";
import { reviewApplicationRecord } from "@/lib/admin/crm/service";
import { ApplicationStatus } from "@prisma/client";

const schema = z.object({
  status: z.nativeEnum(ApplicationStatus),
  reviewNotes: z.string().trim().max(4000).optional().or(z.literal(""))
});

export type UpdateApplicationState =
  | { status: "idle" }
  | { status: "success"; message: string }
  | { status: "error"; message: string };

export async function updateApplication(
  applicationId: string,
  expectedStatus: string,
  _prev: UpdateApplicationState,
  formData: FormData
): Promise<UpdateApplicationState> {
  const { user } = await requirePermission("applications.manage");

  const parsed = schema.safeParse({
    status: String(formData.get("status") ?? ""),
    reviewNotes: String(formData.get("reviewNotes") ?? "")
  });
  const expected = z.nativeEnum(ApplicationStatus).safeParse(expectedStatus);
  if (!parsed.success || !expected.success) {
    return { status: "error", message: "Données invalides." };
  }

  const result = await reviewApplicationRecord({
    applicationId,
    adminId: user.id,
    expectedStatus: expected.data,
    nextStatus: parsed.data.status,
    notes: parsed.data.reviewNotes || null
  });
  if (!result.ok) {
    return {
      status: "error",
      message:
        result.code === "NOT_FOUND"
          ? "Candidature introuvable."
          : result.code === "CONFLICT"
            ? "Cette candidature a été modifiée entre-temps par quelqu'un d'autre. Rechargez la page."
            : "Changement de statut non autorisé (une décision ne peut être que rouverte)."
    };
  }

  revalidatePath(`/admin/applications`);
  revalidatePath(`/admin/applications/${applicationId}`);
  revalidatePath(`/admin/audit-log`);

  return { status: "success", message: "Candidature mise à jour." };
}
