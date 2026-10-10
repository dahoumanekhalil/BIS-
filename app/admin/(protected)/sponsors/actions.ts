"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import fs from "fs/promises";
import path from "path";
import crypto from "crypto";
import { prisma } from "@/lib/db";
import { requirePermission } from "@/lib/admin/auth";
import { audit } from "@/lib/admin/audit";
import { PartnerTier } from "@prisma/client";

const ALLOWED_MIME = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/svg+xml",
  "image/gif"
]);
const MAX_FILE_BYTES = 2 * 1024 * 1024; // 2MB

// The only local logo path this module ever produces (persistLogoFile:
// `${slug}-${hex}.${ext}` under /sponsors/). Anything else is rejected.
const LOCAL_LOGO_RE = /^\/sponsors\/[a-z0-9-]+\.(png|jpg|webp|gif|svg)$/;

// Magic-byte check: the stored extension (and therefore the Content-Type
// the file is later served with) must match what the bytes really are.
// SVG files are additionally served with a script-free CSP sandbox
// (next.config.mjs, /sponsors/:path*), so an embedded <script> never runs
// even when the file is opened directly.
function contentMatchesMime(buf: Buffer, mime: string): boolean {
  const starts = (sig: number[], offset = 0) => sig.every((b, i) => buf[offset + i] === b);
  switch (mime) {
    case "image/png":
      return starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case "image/jpeg":
      return starts([0xff, 0xd8, 0xff]);
    case "image/gif":
      return starts([0x47, 0x49, 0x46, 0x38]); // "GIF8"
    case "image/webp":
      return starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8); // "RIFF"…"WEBP"
    case "image/svg+xml": {
      const head = buf.subarray(0, 1024).toString("utf8").replace(/^﻿/, "").trimStart();
      // Comment bodies are `(?:[^-]|-(?!->))*` — they cannot contain `-->`,
      // so a run of comments has exactly one parse (no catastrophic
      // backtracking / ReDoS on a crafted head of many `<!---->`).
      return /^(<\?xml[^>]*>\s*)?(<!--(?:[^-]|-(?!->))*-->\s*)*(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(head);
    }
    default:
      return false;
  }
}

function slugify(input: string): string {
  return input
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

async function ensureUniqueSlug(base: string, excludeId?: string): Promise<string> {
  let slug = base || `sponsor-${Date.now()}`;
  let i = 1;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const existing = await prisma.partner.findUnique({ where: { slug } });
    if (!existing || existing.id === excludeId) return slug;
    i += 1;
    slug = `${base}-${i}`;
  }
}

// Validation failures carry a user-facing message; anything else (fs errors
// with absolute paths, etc.) is reported generically.
class LogoRejectedError extends Error {}

async function persistLogoFile(file: File, slug: string): Promise<string> {
  if (!ALLOWED_MIME.has(file.type)) {
    throw new LogoRejectedError(
      "Format non supporté (PNG, JPEG, WEBP, SVG ou GIF uniquement)."
    );
  }
  if (file.size > MAX_FILE_BYTES) {
    throw new LogoRejectedError("Fichier trop volumineux (max 2 Mo).");
  }
  const buffer = Buffer.from(await file.arrayBuffer());
  // `file.type` is whatever the client claims — verify the actual bytes.
  if (!contentMatchesMime(buffer, file.type)) {
    throw new LogoRejectedError("Le contenu du fichier ne correspond pas à son format.");
  }
  // Derive extension from the mime type — filenames can lie.
  const ext =
    file.type === "image/svg+xml"
      ? "svg"
      : (file.type.split("/")[1] ?? "png").replace("jpeg", "jpg");
  const stamp = crypto.randomBytes(4).toString("hex");
  const filename = `${slug}-${stamp}.${ext}`;
  const dir = path.join(process.cwd(), "public", "sponsors");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, filename), buffer);
  return `/sponsors/${filename}`;
}

function safeExternalUrl(url: string): string | null {
  const t = url.trim();
  if (!t) return null;
  if (!/^https?:\/\//i.test(t)) return null;
  return t;
}

/* --------------------------------- SCHEMAS --------------------------------- */

const baseSchema = z.object({
  name: z.string().trim().min(1, "Nom requis").max(120),
  tier: z.nativeEnum(PartnerTier),
  website: z
    .string()
    .transform((v) => v.trim())
    .refine((v) => v === "" || /^https?:\/\//i.test(v), {
      message: "L'URL doit commencer par http:// ou https://"
    })
    .transform((v) => (v === "" ? null : v)),
  logoUrl: z
    .string()
    .transform((v) => v.trim())
    // External: any http(s) URL. Local: ONLY the exact shape persistLogoFile
    // generates — never an arbitrary "/…" path (which deleteSponsor would
    // later unlink, e.g. "/sponsors/../../.env").
    .refine((v) => v === "" || /^https?:\/\//i.test(v) || LOCAL_LOGO_RE.test(v), {
      message: "URL invalide"
    })
    .transform((v) => (v === "" ? null : v))
});

export type SponsorState =
  | { status: "idle" }
  | { status: "success"; message: string; id?: string }
  | {
      status: "error";
      message: string;
      fieldErrors?: Record<string, string>;
    };

/* --------------------------------- CREATE --------------------------------- */

export async function createSponsor(
  _prev: SponsorState,
  formData: FormData
): Promise<SponsorState> {
  const { user } = await requirePermission("sponsors.manage");

  const raw = {
    name: String(formData.get("name") ?? ""),
    tier: String(formData.get("tier") ?? "ECOSYSTEM"),
    website: String(formData.get("website") ?? ""),
    logoUrl: String(formData.get("logoUrl") ?? "")
  };
  const parsed = baseSchema.safeParse(raw);
  if (!parsed.success) {
    const fe: Record<string, string> = {};
    for (const i of parsed.error.issues) fe[i.path.join(".")] = i.message;
    return {
      status: "error",
      message: "Merci de vérifier les informations saisies.",
      fieldErrors: fe
    };
  }

  const event = await prisma.event.findFirst({
    where: { slug: "getplus-summit-2027" }
  });
  if (!event) {
    return { status: "error", message: "Événement introuvable." };
  }

  const slug = await ensureUniqueSlug(slugify(parsed.data.name));

  // Append to the end of its tier — user can drag to reorder afterwards.
  const last = await prisma.partner.findFirst({
    where: { tier: parsed.data.tier },
    orderBy: { order: "desc" },
    select: { order: true }
  });
  const nextOrder = (last?.order ?? -1) + 1;

  // Handle logo upload (takes precedence over URL).
  let finalLogoUrl = parsed.data.logoUrl;
  const uploaded = formData.get("logoFile");
  if (uploaded instanceof File && uploaded.size > 0) {
    try {
      finalLogoUrl = await persistLogoFile(uploaded, slug);
    } catch (e) {
      return {
        status: "error",
        message:
          e instanceof LogoRejectedError ? e.message : "Impossible d'enregistrer le logo."
      };
    }
  }

  const created = await prisma.partner.create({
    data: {
      eventId: event.id,
      slug,
      name: parsed.data.name,
      tier: parsed.data.tier,
      order: nextOrder,
      website: safeExternalUrl(parsed.data.website ?? "") ?? null,
      logoUrl: finalLogoUrl
    }
  });

  await audit({
    userId: user.id,
    action: "sponsor.create",
    entity: "Partner",
    entityId: created.id,
    meta: { name: created.name, tier: created.tier }
  });

  revalidatePath("/admin/sponsors");
  redirect(`/admin/sponsors?created=${encodeURIComponent(created.name)}`);
}

/* --------------------------------- UPDATE --------------------------------- */

export async function updateSponsor(
  id: string,
  _prev: SponsorState,
  formData: FormData
): Promise<SponsorState> {
  const { user } = await requirePermission("sponsors.manage");

  const before = await prisma.partner.findUnique({ where: { id } });
  if (!before) return { status: "error", message: "Sponsor introuvable." };

  const raw = {
    name: String(formData.get("name") ?? ""),
    tier: String(formData.get("tier") ?? "ECOSYSTEM"),
    website: String(formData.get("website") ?? ""),
    logoUrl: String(formData.get("logoUrl") ?? "")
  };
  const parsed = baseSchema.safeParse(raw);
  if (!parsed.success) {
    const fe: Record<string, string> = {};
    for (const i of parsed.error.issues) fe[i.path.join(".")] = i.message;
    return {
      status: "error",
      message: "Merci de vérifier les informations saisies.",
      fieldErrors: fe
    };
  }

  // When tier changes, append to the end of the new tier.
  const finalTier = parsed.data.tier;
  let finalOrder = before.order;
  if (finalTier !== before.tier) {
    const last = await prisma.partner.findFirst({
      where: { tier: finalTier },
      orderBy: { order: "desc" },
      select: { order: true }
    });
    finalOrder = (last?.order ?? -1) + 1;
  }

  // If the name changed, regenerate slug (unique).
  const slug =
    parsed.data.name !== before.name
      ? await ensureUniqueSlug(slugify(parsed.data.name), before.id)
      : before.slug;

  let finalLogoUrl = parsed.data.logoUrl;
  const uploaded = formData.get("logoFile");
  if (uploaded instanceof File && uploaded.size > 0) {
    try {
      finalLogoUrl = await persistLogoFile(uploaded, slug);
    } catch (e) {
      return {
        status: "error",
        message:
          e instanceof LogoRejectedError ? e.message : "Impossible d'enregistrer le logo."
      };
    }
  }

  await prisma.partner.update({
    where: { id },
    data: {
      slug,
      name: parsed.data.name,
      tier: finalTier,
      order: finalOrder,
      website: safeExternalUrl(parsed.data.website ?? "") ?? null,
      logoUrl: finalLogoUrl
    }
  });

  await audit({
    userId: user.id,
    action: "sponsor.update",
    entity: "Partner",
    entityId: id,
    meta: {
      name: parsed.data.name,
      tier: parsed.data.tier
    }
  });

  revalidatePath("/admin/sponsors");
  revalidatePath(`/admin/sponsors/${id}/edit`);
  redirect(`/admin/sponsors?updated=${encodeURIComponent(parsed.data.name)}`);
}

/* --------------------------------- REORDER --------------------------------- */

/**
 * Persist a new display order for a set of sponsors within a single tier.
 * Every id supplied MUST belong to the target tier — the server verifies
 * this to prevent a client from silently moving sponsors across tiers via
 * this endpoint.
 */
export async function reorderSponsors({
  tier,
  orderedIds
}: {
  tier: PartnerTier;
  orderedIds: string[];
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const { user } = await requirePermission("sponsors.manage");

  if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
    return { ok: false, error: "Liste d'ordre vide." };
  }
  if (orderedIds.length > 200) {
    return { ok: false, error: "Trop d'éléments à réordonner." };
  }

  const targets = await prisma.partner.findMany({
    where: { id: { in: orderedIds }, tier },
    select: { id: true }
  });
  if (targets.length !== orderedIds.length) {
    return {
      ok: false,
      error: "Certains sponsors n'appartiennent pas à ce tier."
    };
  }

  // Persist as a single transaction so partial updates never leak.
  await prisma.$transaction(
    orderedIds.map((id, i) =>
      prisma.partner.update({ where: { id }, data: { order: i } })
    )
  );

  await audit({
    userId: user.id,
    action: "sponsor.reorder",
    entity: "Partner",
    meta: { tier, count: orderedIds.length }
  });

  revalidatePath("/admin/sponsors");
  return { ok: true };
}

/* --------------------------------- DELETE --------------------------------- */

export async function deleteSponsor(id: string) {
  const { user } = await requirePermission("sponsors.manage");
  const before = await prisma.partner.findUnique({ where: { id } });
  if (!before) redirect("/admin/sponsors");

  await prisma.partner.delete({ where: { id } });

  // Clean up locally-stored logo file — external URLs are left untouched.
  if (before.logoUrl && LOCAL_LOGO_RE.test(before.logoUrl)) {
    // Defense in depth for rows written before LOCAL_LOGO_RE existed:
    // only ever unlink a file that resolves inside public/sponsors.
    const dir = path.resolve(process.cwd(), "public", "sponsors");
    const abs = path.resolve(dir, path.basename(before.logoUrl));
    // Never delete a file another sponsor still references.
    const stillUsed = await prisma.partner.count({
      where: { logoUrl: before.logoUrl, id: { not: id } }
    });
    if (abs.startsWith(dir + path.sep) && stillUsed === 0) {
      await fs.unlink(abs).catch(() => undefined);
    }
  }

  await audit({
    userId: user.id,
    action: "sponsor.delete",
    entity: "Partner",
    entityId: id,
    meta: { name: before.name, tier: before.tier }
  });

  revalidatePath("/admin/sponsors");
  redirect(`/admin/sponsors?deleted=${encodeURIComponent(before.name)}`);
}
