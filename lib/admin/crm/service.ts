import "server-only";

import {
  ApplicationStatus,
  Prisma,
  RegistrationStatus,
  RegistrationTier,
  RegistrationType
} from "@prisma/client";
import { prisma } from "@/lib/db";

// Data rules of the admin "CRM" (registrants + applications).
//
// Every write here runs in ONE transaction together with its audit row
// (the audit row is written with the transaction client and is NOT
// swallowed): a change and its evidence commit — or fail — together.
// The server actions only authenticate, validate the shape of the input and
// call these functions.

/* ───────────────────────── registrant update ───────────────────────── */

export type RegistrantPatch = {
  firstName: string;
  lastName: string;
  email: string;
  phone: string | null;
  organization: string | null;
  jobTitle: string | null;
  country: string;
  tier: RegistrationTier | null;
  gate: string | null;
  status: RegistrationStatus;
  ticketCode: string | null;
  registrationType: RegistrationType;
};

export type RegistrantUpdateResult =
  | { ok: true }
  | {
      ok: false;
      code: "NOT_FOUND" | "EMAIL_LINKED" | "EMAIL_TAKEN" | "TICKET_TAKEN" | "FAILED";
    };

export async function updateRegistrantRecord(args: {
  id: string;
  adminId: string;
  patch: RegistrantPatch;
}): Promise<RegistrantUpdateResult> {
  try {
    return await prisma.$transaction(async (tx) => {
      const before = await tx.participant.findUnique({ where: { id: args.id } });
      if (!before) return { ok: false, code: "NOT_FOUND" } as const;

      // A registrant linked to a public account keeps the account's email:
      // the account (login, verification, QR ownership) is the source of
      // truth. Changing only one side would desynchronise them.
      if (before.accountUserId && args.patch.email !== before.email) {
        return { ok: false, code: "EMAIL_LINKED" } as const;
      }

      await tx.participant.update({ where: { id: args.id }, data: args.patch });
      await tx.auditLog.create({
        data: {
          userId: args.adminId,
          action: "registrant.update",
          entity: "Participant",
          entityId: args.id,
          meta: { changes: diff(before, args.patch) } as Prisma.InputJsonObject
        }
      });
      return { ok: true } as const;
    });
  } catch (e) {
    const err = e as { code?: string; meta?: { target?: string[] | string } };
    if (err.code === "P2002") {
      const t = String(err.meta?.target ?? "");
      if (t.includes("email")) return { ok: false, code: "EMAIL_TAKEN" };
      if (t.includes("ticketCode")) return { ok: false, code: "TICKET_TAKEN" };
    }
    return { ok: false, code: "FAILED" };
  }
}

function diff(before: Record<string, unknown>, after: Record<string, unknown>) {
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  for (const k of Object.keys(after)) {
    const b = before[k] instanceof Date ? (before[k] as Date).toISOString() : before[k];
    const a = after[k];
    if (String(b ?? "") !== String(a ?? "")) {
      changes[k] = { from: b ?? null, to: a ?? null };
    }
  }
  return changes;
}

/* ───────────────────────── registrant delete ───────────────────────── */

export type RegistrantDeleteResult =
  | { ok: true }
  | { ok: false; code: "NOT_FOUND" | "BAD_REASON" | "HAS_CHECKINS" };

// Permanent deletion is a last resort. It is REFUSED once the person has
// entered the event (check-in history must stay attributable), and it always
// needs a written reason. The audit row keeps a minimal snapshot, including
// the ids of the credentials that the cascade removes.
export async function deleteRegistrantRecord(args: {
  id: string;
  adminId: string;
  reason: string;
}): Promise<RegistrantDeleteResult> {
  const reason = args.reason.trim();
  if (reason.length < 5 || reason.length > 500) return { ok: false, code: "BAD_REASON" };

  return prisma.$transaction(async (tx) => {
    // Row lock: a concurrent check-in (which takes a key-share lock through
    // its foreign key) cannot slip in between the check and the delete.
    await tx.$queryRaw`SELECT id FROM "Participant" WHERE id = ${args.id} FOR UPDATE`;
    const p = await tx.participant.findUnique({
      where: { id: args.id },
      select: {
        firstName: true,
        lastName: true,
        email: true,
        tier: true,
        accountUserId: true,
        credentials: { select: { id: true, status: true } },
        _count: { select: { checkIns: true } }
      }
    });
    if (!p) return { ok: false, code: "NOT_FOUND" } as const;
    if (p._count.checkIns > 0) return { ok: false, code: "HAS_CHECKINS" } as const;

    await tx.participant.delete({ where: { id: args.id } });
    await tx.auditLog.create({
      data: {
        userId: args.adminId,
        action: "registrant.delete",
        entity: "Participant",
        entityId: args.id,
        meta: {
          reason,
          accountLinked: p.accountUserId !== null,
          credentials: p.credentials.map((c) => ({ id: c.id, status: c.status })),
          snapshot: {
            firstName: p.firstName,
            lastName: p.lastName,
            email: p.email,
            tier: p.tier
          }
        } as Prisma.InputJsonObject
      }
    });
    return { ok: true } as const;
  });
}

/* ───────────────────────── application review ───────────────────────── */

// Allowed moves. A decision (APPROVED / REJECTED) can only be re-opened
// (→ UNDER_REVIEW), never flipped silently into another state.
export const APPLICATION_TRANSITIONS: Record<ApplicationStatus, ApplicationStatus[]> = {
  RECEIVED: ["UNDER_REVIEW", "CONTACTED", "APPROVED", "REJECTED"],
  UNDER_REVIEW: ["CONTACTED", "APPROVED", "REJECTED"],
  CONTACTED: ["UNDER_REVIEW", "APPROVED", "REJECTED"],
  APPROVED: ["UNDER_REVIEW"],
  REJECTED: ["UNDER_REVIEW"]
};

export function isAllowedTransition(from: ApplicationStatus, to: ApplicationStatus): boolean {
  return from === to || APPLICATION_TRANSITIONS[from].includes(to);
}

export type ApplicationReviewResult =
  | { ok: true; type: string }
  | { ok: false; code: "NOT_FOUND" | "CONFLICT" | "BAD_TRANSITION" };

// `expectedStatus` is the status the reviewer was looking at. If someone else
// moved the application meanwhile, nothing is written (CONFLICT) instead of
// silently overwriting their decision.
export async function reviewApplicationRecord(args: {
  applicationId: string;
  adminId: string;
  expectedStatus: ApplicationStatus;
  nextStatus: ApplicationStatus;
  notes: string | null;
}): Promise<ApplicationReviewResult> {
  if (!isAllowedTransition(args.expectedStatus, args.nextStatus)) {
    return { ok: false, code: "BAD_TRANSITION" };
  }
  return prisma.$transaction(async (tx) => {
    const current = await tx.application.findUnique({
      where: { id: args.applicationId },
      select: { status: true, type: true, reviewNotes: true }
    });
    if (!current) return { ok: false, code: "NOT_FOUND" } as const;

    const moved = await tx.application.updateMany({
      where: { id: args.applicationId, status: args.expectedStatus },
      data: {
        status: args.nextStatus,
        reviewNotes: args.notes,
        reviewedById: args.adminId,
        reviewedAt: new Date()
      }
    });
    if (moved.count !== 1) return { ok: false, code: "CONFLICT" } as const;

    await tx.auditLog.create({
      data: {
        userId: args.adminId,
        action: "application.update",
        entity: "Application",
        entityId: args.applicationId,
        meta: {
          from: args.expectedStatus,
          to: args.nextStatus,
          type: current.type,
          // Notes are overwritten by design; their previous value is kept here.
          notesBefore: current.reviewNotes,
          notesAfter: args.notes
        } as Prisma.InputJsonObject
      }
    });
    return { ok: true, type: current.type } as const;
  });
}
