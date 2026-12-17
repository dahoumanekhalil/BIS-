// TEST SUPPORT ONLY — seeds a DR_VALIDATION_V1-shaped dataset into a
// throwaway integration-test database (same entity shapes, sentinel
// values and session→speaker links as `scripts/dr-nonprod-seed.ts`),
// and returns the matching baseline `dataset` section.

import type { PrismaClient } from "@prisma/client";

import type { BaselineDataset } from "../dr-dataset-validation";

const P = "DR_VALIDATION";

export async function seedDrValidationDataset(
  prisma: PrismaClient,
  operator: { id: string; email: string; passwordHash: string }
): Promise<BaselineDataset> {
  const event = await prisma.event.create({
    data: {
      slug: "dr-validation-event-001",
      name: `${P}_EVENT`,
      tagline: `${P}_TAGLINE`,
      description: `${P}_EVENT_DESC`,
      startsAt: new Date("2026-11-01T09:00:00Z"),
      endsAt: new Date("2026-11-03T18:00:00Z"),
      city: "DR_CITY",
      venue: "DR_VENUE",
      country: "DR_COUNTRY",
      expectedAttendees: 42
    }
  });
  const emails: string[] = [];
  for (let i = 1; i <= 7; i++) {
    const email = `dr-validation-participant-${i}@dr-nonprod.local`;
    emails.push(email);
    await prisma.participant.create({
      data: {
        eventId: event.id,
        firstName: `${P}_FIRST_${i}`,
        lastName: `${P}_LAST_${i}`,
        email,
        organization: `${P}_ORG`,
        country: "DR_COUNTRY"
      }
    });
  }
  const speakers = [];
  for (let i = 1; i <= 3; i++) {
    speakers.push(
      await prisma.speaker.create({
        data: {
          eventId: event.id,
          slug: `dr-validation-speaker-${i}`,
          fullName: `${P}_SPEAKER_${i}`,
          title: `${P}_TITLE`,
          organization: `${P}_ORG`
        }
      })
    );
  }
  const sessions = [];
  for (let i = 1; i <= 2; i++) {
    sessions.push(
      await prisma.session.create({
        data: {
          eventId: event.id,
          slug: `dr-validation-session-${i}`,
          title: `${P}_SESSION_${i}`,
          summary: `${P}_SESSION_${i}_SUMMARY`,
          startsAt: new Date(`2026-11-01T${9 + i}:00:00Z`),
          durationMin: 45
        }
      })
    );
  }
  await prisma.sessionSpeaker.createMany({
    data: [
      { sessionId: sessions[0]!.id, speakerId: speakers[0]!.id },
      { sessionId: sessions[0]!.id, speakerId: speakers[1]!.id },
      { sessionId: sessions[1]!.id, speakerId: speakers[2]!.id }
    ]
  });
  await prisma.adminUser.create({
    data: {
      id: operator.id,
      email: operator.email,
      name: `${P}_OPERATOR`,
      passwordHash: operator.passwordHash,
      role: "SUPER_ADMIN",
      status: "ACTIVE"
    }
  });
  return {
    counts: { event: 1, participant: 7, speaker: 3, session: 2, sessionSpeaker: 3, adminUserDr: 1 },
    sentinels: {
      eventSlug: "dr-validation-event-001",
      eventName: `${P}_EVENT`,
      participantEmails: emails,
      speakerSlugs: speakers.map((s) => s.slug),
      sessionSlugs: sessions.map((s) => s.slug),
      operatorEmail: operator.email
    },
    relationships: {
      sessionSpeakerLinks: [
        { session: "dr-validation-session-1", speaker: "dr-validation-speaker-1" },
        { session: "dr-validation-session-1", speaker: "dr-validation-speaker-2" },
        { session: "dr-validation-session-2", speaker: "dr-validation-speaker-3" }
      ]
    }
  };
}
