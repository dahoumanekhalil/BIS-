// Deterministic DR dataset validation (DR_VALIDATION_V1).
//
// Compares a database against the `dataset` section of
// `dr-validation-baseline.json`: exact counts AND exact identities —
// event slug + name, participant e-mails (on that event), speaker slugs,
// session slugs, session→speaker links, and the operator account. Used
// by the post-restore validation script and the remote-restore
// integration test, so both judge a restore by the same rules.
//
// Read-only. Returns booleans and counts only — no row content.

import type { PrismaClient } from "@prisma/client";

export type BaselineDataset = {
  counts: {
    event: number;
    participant: number;
    speaker: number;
    session: number;
    sessionSpeaker: number;
    adminUserDr: number;
  };
  sentinels: {
    eventSlug: string;
    eventName: string;
    participantEmails: string[];
    speakerSlugs: string[];
    sessionSlugs: string[];
    operatorEmail: string;
  };
  relationships: {
    sessionSpeakerLinks: Array<{ session: string; speaker: string }>;
  };
};

export type DatasetValidation = {
  ok: boolean;
  counts: BaselineDataset["counts"];
  checks: Record<string, boolean>;
};

const sameSet = (a: string[], b: string[]) =>
  a.length === b.length &&
  JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

export async function validateDeterministicDataset(
  prisma: PrismaClient,
  expected: BaselineDataset,
  operator: { id: string; email: string; role: string }
): Promise<DatasetValidation> {
  const counts = {
    event: await prisma.event.count(),
    participant: await prisma.participant.count(),
    speaker: await prisma.speaker.count(),
    session: await prisma.session.count(),
    sessionSpeaker: await prisma.sessionSpeaker.count(),
    adminUserDr: await prisma.adminUser.count()
  };
  const S = expected.sentinels;
  const event = await prisma.event.findUnique({
    where: { slug: S.eventSlug },
    select: { id: true, name: true }
  });
  const participants = event
    ? await prisma.participant.findMany({ where: { eventId: event.id }, select: { email: true } })
    : [];
  const speakers = await prisma.speaker.findMany({ select: { slug: true, eventId: true } });
  const sessions = await prisma.session.findMany({ select: { slug: true, eventId: true } });
  const links = await prisma.sessionSpeaker.findMany({
    select: { session: { select: { slug: true } }, speaker: { select: { slug: true } } }
  });
  const admins = await prisma.adminUser.findMany({
    select: { id: true, email: true, role: true, status: true }
  });

  const checks: Record<string, boolean> = {
    countEvent: counts.event === expected.counts.event,
    countParticipant: counts.participant === expected.counts.participant,
    countSpeaker: counts.speaker === expected.counts.speaker,
    countSession: counts.session === expected.counts.session,
    countSessionSpeaker: counts.sessionSpeaker === expected.counts.sessionSpeaker,
    countAdminUser: counts.adminUserDr === expected.counts.adminUserDr,
    eventSlugAndName: event?.name === S.eventName,
    participantEmails: sameSet(participants.map((p) => p.email), S.participantEmails),
    speakerSlugs: sameSet(speakers.map((s) => s.slug), S.speakerSlugs),
    speakersOnEvent: event !== null && speakers.every((s) => s.eventId === event.id),
    sessionSlugs: sameSet(sessions.map((s) => s.slug), S.sessionSlugs),
    sessionsOnEvent: event !== null && sessions.every((s) => s.eventId === event.id),
    sessionSpeakerLinks: sameSet(
      links.map((l) => `${l.session.slug}>${l.speaker.slug}`),
      expected.relationships.sessionSpeakerLinks.map((l) => `${l.session}>${l.speaker}`)
    ),
    operatorIdentity:
      admins.length === 1 &&
      admins[0]!.id === operator.id &&
      admins[0]!.email === operator.email &&
      admins[0]!.email === S.operatorEmail &&
      admins[0]!.role === operator.role &&
      admins[0]!.status === "ACTIVE"
  };
  return { ok: Object.values(checks).every(Boolean), counts, checks };
}
