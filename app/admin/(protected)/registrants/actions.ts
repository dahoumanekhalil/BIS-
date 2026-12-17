"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requirePermission } from "@/lib/admin/auth";
import { deleteRegistrantRecord, updateRegistrantRecord } from "@/lib/admin/crm/service";
import {
  RegistrationStatus,
  RegistrationTier,
  RegistrationType
} from "@prisma/client";

// Every free-text field is length-capped: the values are written to the
// database, copied into audit rows and surfaced in reports.
const optionalTrimmed = (max: number) =>
  z
    .string()
    .transform((v) => v.trim())
    .refine((v) => v.length <= max, "Valeur trop longue")
    .transform((v) => (v.length === 0 ? null : v));

const nullableEnum = <T extends z.EnumLike>(e: T) =>
  z
    .string()
    .transform((v) => v.trim())
    .transform((v) => (v.length === 0 ? null : v))
    .refine(
      (v) => v == null || Object.values(e as Record<string, string>).includes(v),
      { message: "Valeur invalide" }
    )
    .transform((v) => v as z.infer<z.ZodNativeEnum<T>> | null);

// Payment-removal Phase 3: `paymentStatus / paymentAmount / paymentRef`
// entries removed from the schema alongside the Prisma column drop.
const updateSchema = z.object({
  firstName: z.string().trim().min(1, "Prénom requis").max(120),
  lastName: z.string().trim().min(1, "Nom requis").max(120),
  email: z.string().trim().toLowerCase().email("Email invalide").max(254),
  // Optional: registrants created from an account signup have no phone yet.
  phone: z
    .string()
    .trim()
    .refine((v) => v === "" || (v.length >= 4 && v.length <= 32), "Téléphone invalide")
    .transform((v) => (v === "" ? null : v)),
  organization: optionalTrimmed(160),
  jobTitle: optionalTrimmed(160),
  country: z.string().trim().min(1, "Pays requis").max(80),
  tier: nullableEnum(RegistrationTier),
  gate: optionalTrimmed(40),
  status: z.nativeEnum(RegistrationStatus),
  ticketCode: optionalTrimmed(40),
  registrationType: z.nativeEnum(RegistrationType)
});

export type UpdateState =
  | { status: "idle" }
  | { status: "success"; message: string }
  | {
      status: "error";
      message: string;
      fieldErrors?: Record<string, string>;
    };

export async function updateRegistrant(
  id: string,
  _prev: UpdateState,
  formData: FormData
): Promise<UpdateState> {
  const { user } = await requirePermission("registrants.edit");

  const raw = {
    firstName: String(formData.get("firstName") ?? ""),
    lastName: String(formData.get("lastName") ?? ""),
    email: String(formData.get("email") ?? ""),
    phone: String(formData.get("phone") ?? ""),
    organization: String(formData.get("organization") ?? ""),
    jobTitle: String(formData.get("jobTitle") ?? ""),
    country: String(formData.get("country") ?? "Algérie"),
    tier: String(formData.get("tier") ?? ""),
    gate: String(formData.get("gate") ?? ""),
    status: String(formData.get("status") ?? "REGISTERED"),
    ticketCode: String(formData.get("ticketCode") ?? ""),
    registrationType: String(formData.get("registrationType") ?? "ATTENDEE")
  };

  const parsed = updateSchema.safeParse(raw);
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      fieldErrors[issue.path.join(".")] = issue.message;
    }
    return {
      status: "error",
      message: "Merci de vérifier les informations saisies.",
      fieldErrors
    };
  }

  const result = await updateRegistrantRecord({
    id,
    adminId: user.id,
    patch: parsed.data
  });
  if (!result.ok) {
    switch (result.code) {
      case "NOT_FOUND":
        return { status: "error", message: "Inscrit introuvable." };
      case "EMAIL_LINKED":
        return {
          status: "error",
          message:
            "Cet inscrit est lié à un compte : son email est géré par le compte et ne peut pas être modifié ici.",
          fieldErrors: { email: "Email géré par le compte" }
        };
      case "EMAIL_TAKEN":
        return {
          status: "error",
          message: "Un inscrit avec cet email existe déjà.",
          fieldErrors: { email: "Email déjà utilisé" }
        };
      case "TICKET_TAKEN":
        return {
          status: "error",
          message: "Ce code ticket est déjà attribué.",
          fieldErrors: { ticketCode: "Code déjà utilisé" }
        };
      default:
        return { status: "error", message: "Impossible d'enregistrer les modifications." };
    }
  }

  revalidatePath(`/admin/registrants/${id}`);
  revalidatePath(`/admin/registrants`);
  revalidatePath(`/admin/dashboard`);

  return { status: "success", message: "Modifications enregistrées." };
}

export type DeleteRegistrantState = { ok: false; message: string };

// Permanent deletion needs a written reason and is refused once the person
// has checked in (see lib/admin/crm/service.ts). Redirects on success.
export async function deleteRegistrant(
  id: string,
  reason: string
): Promise<DeleteRegistrantState> {
  const { user } = await requirePermission("registrants.delete");
  const result = await deleteRegistrantRecord({
    id,
    adminId: user.id,
    reason: typeof reason === "string" ? reason : ""
  });
  if (!result.ok) {
    if (result.code === "NOT_FOUND") redirect("/admin/registrants");
    return {
      ok: false,
      message:
        result.code === "BAD_REASON"
          ? "Indiquez le motif de la suppression (5 à 500 caractères)."
          : "Suppression refusée : cet inscrit a déjà des check-ins (historique à conserver). Annulez l'inscription à la place."
    };
  }

  revalidatePath(`/admin/registrants`);
  revalidatePath(`/admin/dashboard`);
  redirect("/admin/registrants?deleted=1");
}
