import type { DigestMetrics } from "./metrics";
import { frenchDate, type ReportWindow } from "./periods";

// Turns metrics into the template variables of the digest emails (pure).
// Values are plain text (the email renderer HTML-escapes them) and never
// empty (an empty variable would leave a blank block).

const STATUS_LABEL: Record<string, string> = {
  REGISTERED: "À confirmer",
  CONFIRMED: "Confirmés",
  CANCELLED: "Annulés",
  PENDING: "En attente"
};
const TYPE_LABEL: Record<string, string> = {
  SPONSOR: "Sponsors",
  PARTNER: "Partenaires",
  SPEAKER: "Intervenants",
  CONTENT_CREATOR: "Créateurs de contenu"
};
const RESULT_LABEL: Record<string, string> = {
  VALID: "valides",
  ALREADY_CHECKED_IN: "déjà entrés",
  WRONG_GATE: "mauvaise porte",
  WRONG_TIME: "hors horaire",
  CANCELLED: "annulés",
  UNKNOWN: "inconnus"
};

function delta(now: number, prev: number, ref: string): string {
  const d = now - prev;
  const sign = d > 0 ? "+" : d < 0 ? "−" : "±";
  return `${sign}${Math.abs(d)} vs ${ref} (${prev})`;
}

const lines = (...l: string[]) => l.join("\n");
// User-controlled text (e.g. a country name) must not be able to add lines to
// the report: strip control characters / newlines and cap the length.
const clean = (s: string, max = 60) =>
  s.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").trim().slice(0, max);
const or = (s: string) => (s.trim() ? s : "—");

export type DigestVars = Record<string, string>;

export function buildDigestVars(
  w: ReportWindow,
  m: DigestMetrics,
  siteUrl = "https://app.brandimpactsummit.org"
): DigestVars {
  const ref = w.kind === "daily" ? "la veille" : "la semaine précédente";
  const r = m.registrants;
  const a = m.accounts;

  const alerts: string[] = [];
  if (m.emails.failed > 0) alerts.push(`${m.emails.failed} email(s) en échec d'envoi.`);
  if (m.emails.backlogOver1h > 0) {
    alerts.push(`${m.emails.backlogOver1h} email(s) en attente depuis plus d'1 h (worker d'envoi ?).`);
  }
  if (m.backup.failedInPeriod > 0) alerts.push(`${m.backup.failedInPeriod} sauvegarde(s) en échec.`);
  const age = m.backup.lastGoodAt ? m.generatedAt.getTime() - m.backup.lastGoodAt.getTime() : null;
  if (age === null) alerts.push("Aucune sauvegarde réussie enregistrée.");
  else if (age > 36 * 3600 * 1000) {
    alerts.push(`Dernière sauvegarde réussie il y a ${Math.floor(age / 3600000)} h (> 36 h).`);
  }
  if (a.unverifiedTotal > 0 && a.total > 0 && a.unverifiedTotal / a.total > 0.3) {
    alerts.push(
      `${a.unverifiedTotal} compte(s) non vérifié(s) sur ${a.total} (${Math.round((a.unverifiedTotal / a.total) * 100)} %).`
    );
  }
  if (m.applications.pendingTotal > 0) {
    alerts.push(`${m.applications.pendingTotal} candidature(s) en attente de traitement.`);
  }

  const status = Object.entries(m.registrants.byStatus)
    .map(([k, n]) => `${STATUS_LABEL[k] ?? k} : ${n}`)
    .join(" · ");
  const countries = r.topCountries.map((c) => `${clean(c.country)} (${c.count})`).join(", ");
  const types = Object.entries(m.applications.newByType)
    .map(([k, n]) => `${TYPE_LABEL[k] ?? k} : ${n}`)
    .join(" · ");
  const results = Object.entries(m.checkins.byResult)
    .map(([k, n]) => `${RESULT_LABEL[k] ?? k} : ${n}`)
    .join(" · ");
  const decided = Object.entries(m.applications.decided)
    .map(([k, n]) => `${k === "APPROVED" ? "Approuvées" : "Refusées"} : ${n}`)
    .join(" · ");

  const dailyLines =
    w.kind === "weekly"
      ? m.daily
          .map((d) => `${d.day} — inscrits : ${d.registrants} · comptes : ${d.accounts}`)
          .join("\n")
      : "";

  const channelLine = (c: { APP: number; WEB: number; UNKNOWN: number }) =>
    `application : ${c.APP} · site web : ${c.WEB}${c.UNKNOWN ? ` · non déterminé : ${c.UNKNOWN}` : ""}`;

  return {
    reportTitle: w.kind === "daily" ? "Rapport quotidien" : "Rapport hebdomadaire",
    periodLabel: w.label,
    statNewRegistrants: `${r.newInPeriod}  (${delta(r.newInPeriod, r.newInPrev, ref)})`,
    statNewViaApp: String(r.newByChannel.APP),
    statNewViaWeb: String(r.newByChannel.WEB),
    statNewUnknown: String(r.newByChannel.UNKNOWN),
    statNewAccounts: `${a.newInPeriod}  (${delta(a.newInPeriod, a.newInPrev, ref)})`,
    statVerifiedAccounts: String(a.verifiedInPeriod),
    statTotalRegistrants: String(r.total),
    statTotalViaApp: String(r.totalByChannel.APP),
    statTotalViaWeb: String(r.totalByChannel.WEB),
    statTotalUnknown: String(r.totalByChannel.UNKNOWN),
    statCheckins: `${m.checkins.total}  (${delta(m.checkins.total, m.checkins.prevTotal, ref)})`,
    sectionRegistrations: lines(
      `Nouveaux inscrits (compte vérifié) : ${channelLine(r.newByChannel)}`,
      `Nouveaux comptes créés : ${channelLine(a.newByChannel)}`,
      `Total inscrits : ${r.total} — ${channelLine(r.totalByChannel)}`,
      `Répartition par statut : ${or(status)}`,
      `Pays (période) : ${or(countries)}`,
      `Comptes non vérifiés (total) : ${a.unverifiedTotal} sur ${a.total}`
    ),
    sectionApplications: lines(
      `Nouvelles candidatures : ${m.applications.newInPeriod} (${delta(
        m.applications.newInPeriod,
        m.applications.newInPrev,
        ref
      )}) — ${or(types)}`,
      `Décisions de la période : ${or(decided)}`,
      `En attente de traitement (total) : ${m.applications.pendingTotal}`,
      `Messages de contact reçus : ${m.contactMessages}`
    ),
    sectionAccess: lines(
      `Check-ins : ${or(results)}`,
      `Personnes différentes admises (depuis le début) : ${m.checkins.uniqueAdmittedAllTime}`,
      `Badges émis : ${m.badges.issued} · régénérés : ${m.badges.regenerated} · révoqués : ${m.badges.revoked}`,
      `Badges actifs (total) : ${m.badges.activeTotal}`
    ),
    sectionHealth: lines(
      `Emails : ${m.emails.sent} envoyés · ${m.emails.failed} en échec · ${m.emails.queued} en file`,
      `Dernière sauvegarde réussie : ${
        m.backup.lastGoodAt ? frenchDate(m.backup.lastGoodAt, false) + " " + hhmm(m.backup.lastGoodAt) : "aucune"
      }`
    ),
    sectionAlerts: alerts.length ? alerts.map((x) => `• ${x}`).join("\n") : "Aucune alerte.",
    sectionDaily: or(dailyLines),
    adminUrl: `${siteUrl}/admin/dashboard`
  };
}

function hhmm(d: Date): string {
  const l = new Date(d.getTime() + 60 * 60 * 1000);
  return `${String(l.getUTCHours()).padStart(2, "0")}:${String(l.getUTCMinutes()).padStart(2, "0")}`;
}
