"use server";

import { redirect } from "next/navigation";
import { prisma } from "@/lib/db";
import {
  createSession,
  setSessionCookie,
  readSessionToken,
  clearSessionCookie,
  invalidateSession
} from "@/lib/admin/auth";
import { audit } from "@/lib/admin/audit";
import { verifyAdminLogin } from "@/lib/admin/login-service";
import { THROTTLED_MESSAGE } from "@/lib/rate-limit";
import { clientIp } from "@/lib/client-ip";

// Speaker portal login. Speakers authenticate with AdminUser credentials,
// so this MUST go through the same hardened `verifyAdminLogin` as the
// admin login (IP + email throttle shared with /admin/login, DUMMY_HASH
// timing equalisation, one generic message). `requireSpeaker` makes a
// valid password on a non-speaker account indistinguishable from a wrong
// one — previously a distinct message revealed that the password was
// right, and no attempt was throttled.

export type SpeakerLoginState =
  | { status: "idle" }
  | { status: "error"; message: string };

const GENERIC_ERROR = {
  status: "error" as const,
  message: "Identifiants invalides."
};

const THROTTLED = {
  status: "error" as const,
  message: THROTTLED_MESSAGE
};

export async function speakerLogin(
  _prev: SpeakerLoginState,
  formData: FormData
): Promise<SpeakerLoginState> {
  const email = String(formData.get("email") ?? "");
  const password = String(formData.get("password") ?? "");

  const ip = await clientIp();
  const outcome = await verifyAdminLogin({ email, password, ip, requireSpeaker: true });
  if (outcome.ok === false) {
    return outcome.kind === "THROTTLED" ? THROTTLED : GENERIC_ERROR;
  }
  if (outcome.speakerId === undefined) return GENERIC_ERROR; // unreachable with requireSpeaker

  const token = await createSession(outcome.userId);
  await setSessionCookie(token);
  await prisma.adminUser.update({
    where: { id: outcome.userId },
    data: { lastLoginAt: new Date() }
  });
  await audit({
    userId: outcome.userId,
    action: "speaker.login",
    entity: "Speaker",
    entityId: outcome.speakerId
  });

  redirect("/speaker/dashboard");
}

export async function speakerLogout() {
  const token = await readSessionToken();
  if (token) {
    // Phase 15 — `invalidateSession` hashes the raw cookie token
    // internally and returns the userId of the deleted session so we
    // can audit the speaker.logout event after the row is dropped.
    const session = await invalidateSession(token);
    if (session) {
      await audit({
        userId: session.userId,
        action: "speaker.logout",
        entity: "AdminUser",
        entityId: session.userId
      });
    }
  }
  await clearSessionCookie();
  redirect("/speaker/login");
}