import type { EmailContent } from "@/lib/email/render";
import { SITE_URL } from "@/lib/email/tokens";

// Payment-removal Phase 3: the `payment` template category is retired
// alongside the `paymentAmount` / `paymentRef` variables and the
// `payment-confirmed` / `payment-reminder` / `room-registration-*paid` /
// `room-registration-pending-payment` / `room-registration-refunded`
// templates below. Rooms are FREE-only after this phase, so the only
// surviving room template is the plain FREE confirmation.
export type EmailTemplateCategory =
  | "onboarding"
  | "logistics"
  | "reminder"
  | "post-event"
  | "application"
  | "security"
  | "room"
  | "contact"
  | "system"
  | "custom";

export type EmailTemplate = {
  key: string;
  category: EmailTemplateCategory;
  label: string;
  description: string;
  subject: string;
  eyebrow?: string;
  content: EmailContent;
};

export const CATEGORY_LABEL: Record<EmailTemplateCategory, string> = {
  onboarding: "Accueil",
  logistics: "Logistique",
  reminder: "Rappel",
  "post-event": "Post-événement",
  application: "Candidature",
  security: "Sécurité",
  room: "Salle",
  contact: "Contact",
  system: "Système",
  custom: "Personnalisé"
};

// Available variables that can be interpolated inside subject/body/blocks.
// New keys added by the Email Infrastructure Phase are grouped at the bottom.
export const EMAIL_VARIABLES = [
  "firstName",
  "lastName",
  "fullName",
  "email",
  "tier",
  "gate",
  "ticketCode",
  "eventDate",
  "eventVenue",

  // Email Infrastructure — auth flows
  "verificationUrl",
  "resetUrl",
  "expiresInHours",

  // Email Infrastructure — room registration (FREE-only after
  // Payment-removal Phase 3; roomPrice / roomCurrency retired)
  "roomName",

  // Email Infrastructure — contact form relay
  "contactName",
  "contactEmail",
  "contactOrganization",
  "contactReason",
  "contactSubject",
  "contactMessage",

  // Email Infrastructure — admin test
  "adminName",
  "issuedAt"
] as const;

export type EmailVarKey = (typeof EMAIL_VARIABLES)[number];

const SITE = SITE_URL;

export const EMAIL_TEMPLATES: EmailTemplate[] = [
  {
    key: "welcome",
    category: "onboarding",
    label: "Bienvenue",
    description: "Confirmation d'inscription initiale, ton chaleureux.",
    subject: "Bienvenue au BIS 2027, {{firstName}}",
    eyebrow: "BIS 2027 · Inscription",
    content: {
      eyebrow: "BIS 2027 · Inscription",
      heading: "Bienvenue au BIS 2027, {{firstName}}.",
      paragraphs: [
        "Merci de vous être inscrit·e au Algeria Brand Impact Summit 2027. Votre profil est enregistré.",
        "Vous recevrez votre pass digital et votre porte d'accès dès la confirmation de votre inscription."
      ],
      infoCard: {
        title: "Récapitulatif",
        rows: [
          { label: "Nom", value: "{{firstName}} {{lastName}}" },
          { label: "Email", value: "{{email}}" },
          { label: "Tier", value: "{{tier}}" },
          { label: "Date", value: "{{eventDate}}" },
          { label: "Lieu", value: "{{eventVenue}}" }
        ]
      },
      cta: { label: "Accéder à mon espace", url: `${SITE}/inscription` },
      note: "Une question ? Répondez simplement à cet email — notre équipe reviendra vers vous sous 48 heures ouvrées."
    }
  },
  // Payment-removal Phase 3: `payment-confirmed` and `payment-reminder`
  // templates removed alongside the schema drop.
  {
    key: "ticket-delivered",
    category: "logistics",
    label: "Ticket & QR délivré",
    description: "Envoi du code d'accès pour le check-in — visuel fort.",
    subject: "Votre pass BIS 2027 · {{ticketCode}}",
    eyebrow: "BIS 2027 · Accès",
    content: {
      eyebrow: "BIS 2027 · Accès",
      heading: "Votre accès au BIS 2027 est prêt.",
      paragraphs: [
        "Bonjour {{firstName}}, votre pass digital est disponible. Présentez le code ci-dessous à l'entrée — nous vous accueillerons dès 09h00."
      ],
      ticketBlock: {
        ticketCode: "{{ticketCode}}",
        tier: "{{tier}}",
        gate: "{{gate}}",
        date: "{{eventDate}}",
        venue: "{{eventVenue}}"
      },
      cta: { label: "Ouvrir mon billet", url: `${SITE}/inscription` },
      note: "Munissez-vous d'une pièce d'identité et présentez-vous à la porte indiquée."
    }
  },
  {
    key: "gate-assigned",
    category: "logistics",
    label: "Attribution de la porte",
    description: "Notification de la porte physique assignée.",
    subject: "Votre porte d'accès BIS 2027 · {{gate}}",
    eyebrow: "BIS 2027 · Porte d'accès",
    content: {
      eyebrow: "BIS 2027 · Porte d'accès",
      heading: "Votre porte d'accès est confirmée.",
      paragraphs: [
        "Bonjour {{firstName}}, pour fluidifier l'accueil, votre porte d'entrée est confirmée."
      ],
      infoCard: {
        rows: [
          { label: "Porte", value: "{{gate}}" },
          { label: "Fenêtre d'entrée", value: "09h00 – 10h30" },
          { label: "Date", value: "{{eventDate}}" },
          { label: "Lieu", value: "{{eventVenue}}" },
          { label: "Ticket", value: "{{ticketCode}}" }
        ]
      },
      note: "L'accès doit être effectué par la porte indiquée pendant le créneau autorisé."
    }
  },
  {
    key: "day-before",
    category: "reminder",
    label: "Rappel J-1",
    description: "Envoyé la veille pour préparer l'arrivée.",
    subject: "Rendez-vous demain au BIS 2027",
    eyebrow: "BIS 2027 · Rappel J-1",
    content: {
      eyebrow: "BIS 2027 · Rappel J-1",
      heading: "À demain au BIS 2027.",
      paragraphs: [
        "Bonjour {{firstName}}, nous avons hâte de vous accueillir demain au {{eventVenue}}.",
        "Préparez votre code ticket avant votre arrivée — il vous sera demandé à l'entrée."
      ],
      infoCard: {
        title: "Votre journée",
        rows: [
          { label: "Ouverture", value: "09h00" },
          { label: "Porte", value: "{{gate}}" },
          { label: "Tier", value: "{{tier}}" },
          { label: "Ticket", value: "{{ticketCode}}" }
        ]
      },
      cta: { label: "Voir mon billet", url: `${SITE}/inscription` }
    }
  },
  {
    key: "check-in-morning",
    category: "reminder",
    label: "Rappel J-0",
    description: "Envoyé le matin même — clair et opérationnel.",
    subject: "Bon sommet — Votre code d'entrée",
    eyebrow: "BIS 2027 · Jour J",
    content: {
      eyebrow: "BIS 2027 · Jour J",
      heading: "Le BIS commence aujourd'hui.",
      paragraphs: [
        "Bonjour {{firstName}}, bienvenue au jour J du BIS 2027. Rendez-vous au {{eventVenue}} dès 09h00."
      ],
      ticketBlock: {
        ticketCode: "{{ticketCode}}",
        tier: "{{tier}}",
        gate: "{{gate}}",
        date: "Aujourd'hui",
        venue: "{{eventVenue}}"
      },
      note: "Portes ouvertes à 09h00 · Premier talk à 10h00. À tout de suite."
    }
  },
  {
    key: "post-event-thanks",
    category: "post-event",
    label: "Merci post-événement",
    description: "Remerciement + lien vers les replays.",
    subject: "Merci d'avoir été des nôtres au BIS 2027",
    eyebrow: "BIS 2027 · Merci",
    content: {
      eyebrow: "BIS 2027 · Merci",
      heading: "Merci d'avoir participé au BIS 2027.",
      paragraphs: [
        "Bonjour {{firstName}}, merci d'avoir vécu le BIS 2027 avec nous. Votre présence a rendu cette édition possible.",
        "Les replays et ressources seront disponibles dans les prochaines semaines. Nous vous préviendrons dès leur mise en ligne."
      ],
      cta: { label: "Découvrir l'Impact Studio", url: `${SITE}` }
    }
  },
  {
    key: "cancellation",
    category: "post-event",
    label: "Confirmation d'annulation",
    description: "Confirmation d'annulation d'inscription.",
    subject: "Votre inscription BIS 2027 a été annulée",
    eyebrow: "BIS 2027 · Annulation",
    content: {
      eyebrow: "BIS 2027 · Annulation",
      heading: "Votre inscription a été annulée.",
      paragraphs: [
        "Bonjour {{firstName}}, nous confirmons l'annulation de votre inscription au BIS 2027."
      ],
      infoCard: {
        rows: [
          { label: "Nom", value: "{{firstName}} {{lastName}}" },
          { label: "Tier", value: "{{tier}}" }
        ]
      },
      note: "N'hésitez pas à revenir vers nous pour les prochaines éditions."
    }
  },
  {
    key: "waitlist-promotion",
    category: "onboarding",
    label: "Place attribuée (liste d'attente)",
    description: "Attribution d'une place depuis la liste d'attente.",
    subject: "Bonne nouvelle · Votre place BIS 2027 est confirmée",
    eyebrow: "BIS 2027 · Liste d'attente",
    content: {
      eyebrow: "BIS 2027 · Liste d'attente",
      heading: "Une place vient de se libérer.",
      paragraphs: [
        "Bonjour {{firstName}}, une place s'est libérée et nous vous l'attribuons.",
        "Confirmez votre présence sous 48 heures pour verrouiller votre inscription."
      ],
      infoCard: {
        rows: [
          { label: "Tier", value: "{{tier}}" },
          { label: "Porte", value: "{{gate}}" },
          { label: "Ticket", value: "{{ticketCode}}" }
        ]
      },
      cta: { label: "Confirmer ma place", url: `${SITE}/inscription` }
    }
  },

  /* ------------------------------ REGISTRATIONS ------------------------------ */

  {
    key: "registration-visitor-received",
    category: "onboarding",
    label: "Inscription visiteur reçue",
    description:
      "Confirmation d'inscription pour un visiteur individuel.",
    subject: "Votre inscription au BIS 2027 est enregistrée, {{firstName}}",
    eyebrow: "BIS 2027 · Inscription",
    content: {
      eyebrow: "BIS 2027 · Inscription",
      heading: "Bienvenue au BIS 2027, {{firstName}}.",
      paragraphs: [
        "Merci pour votre inscription au Algeria Brand Impact Summit 2027. Votre profil est bien enregistré.",
        "Vous recevrez un email dédié dès que votre pass digital sera prêt, ainsi que votre porte d'accès."
      ],
      infoCard: {
        title: "Récapitulatif",
        rows: [
          { label: "Nom", value: "{{firstName}} {{lastName}}" },
          { label: "Email", value: "{{email}}" },
          { label: "Date", value: "{{eventDate}}" },
          { label: "Lieu", value: "{{eventVenue}}" }
        ]
      },
      cta: { label: "Retour à l'accueil", url: SITE },
      note: "Une question ? Répondez simplement à ce message — notre équipe reviendra vers vous sous 48 heures ouvrées."
    }
  },
  {
    key: "registration-company-received",
    category: "onboarding",
    label: "Inscription entreprise reçue",
    description:
      "Confirmation d'inscription pour une entreprise / organisation.",
    subject: "Inscription entreprise enregistrée · BIS 2027",
    eyebrow: "BIS 2027 · Inscription entreprise",
    content: {
      eyebrow: "BIS 2027 · Inscription entreprise",
      heading: "Votre inscription entreprise est reçue.",
      paragraphs: [
        "Bonjour {{firstName}}, nous avons bien reçu l'inscription de votre organisation au BIS 2027.",
        "Notre équipe reviendra vers vous rapidement pour préparer votre venue et vos accès."
      ],
      infoCard: {
        title: "Contact principal",
        rows: [
          { label: "Nom", value: "{{firstName}} {{lastName}}" },
          { label: "Email", value: "{{email}}" },
          { label: "Date", value: "{{eventDate}}" },
          { label: "Lieu", value: "{{eventVenue}}" }
        ]
      },
      note: "Nous répondons habituellement sous 48 heures ouvrées."
    }
  },

  /* ------------------------------ APPLICATIONS ------------------------------ */

  {
    key: "application-sponsor-received",
    category: "application",
    label: "Candidature sponsor reçue",
    description:
      "Accusé de réception d'une candidature sponsor. Ne promet pas d'acceptation.",
    subject: "Votre candidature sponsor est reçue · BIS 2027",
    eyebrow: "BIS 2027 · Candidature sponsor",
    content: {
      eyebrow: "BIS 2027 · Candidature sponsor",
      heading: "Merci pour votre intérêt.",
      paragraphs: [
        "Bonjour {{firstName}}, nous avons bien reçu la candidature sponsor de votre organisation pour le BIS 2027.",
        "Nos équipes vont étudier votre proposition et reviendront vers vous pour discuter des prochaines étapes."
      ],
      note: "Cette confirmation ne vaut pas engagement. Nous confirmerons formellement toute participation après l'étude de votre dossier."
    }
  },
  {
    key: "application-partner-received",
    category: "application",
    label: "Candidature partenaire reçue",
    description:
      "Accusé de réception d'une candidature partenaire. Ne promet pas d'acceptation.",
    subject: "Votre candidature partenaire est reçue · BIS 2027",
    eyebrow: "BIS 2027 · Candidature partenaire",
    content: {
      eyebrow: "BIS 2027 · Candidature partenaire",
      heading: "Merci pour votre proposition.",
      paragraphs: [
        "Bonjour {{firstName}}, nous avons bien reçu votre candidature partenaire pour le BIS 2027.",
        "Notre équipe partenariats examinera votre dossier et reviendra vers vous."
      ],
      note: "Cette confirmation ne vaut pas engagement. Toute collaboration sera validée après échange."
    }
  },
  {
    key: "application-speaker-received",
    category: "application",
    label: "Candidature intervenant reçue",
    description:
      "Accusé de réception d'une candidature intervenant. Sélection ultérieure.",
    subject: "Votre proposition d'intervention est reçue · BIS 2027",
    eyebrow: "BIS 2027 · Candidature intervenant",
    content: {
      eyebrow: "BIS 2027 · Candidature intervenant",
      heading: "Merci pour votre proposition.",
      paragraphs: [
        "Bonjour {{firstName}}, nous avons bien reçu votre proposition d'intervention pour le BIS 2027.",
        "Notre comité éditorial étudiera votre dossier. La sélection des intervenants sera communiquée dans les prochaines semaines."
      ],
      note: "Cette confirmation ne garantit pas la sélection. Nous reviendrons vers vous à l'issue de l'examen éditorial."
    }
  },
  {
    key: "application-creator-received",
    category: "application",
    label: "Candidature créateur reçue",
    description:
      "Accusé de réception d'une candidature créateur de contenu.",
    subject: "Votre candidature créateur est reçue · BIS 2027",
    eyebrow: "BIS 2027 · Candidature créateur",
    content: {
      eyebrow: "BIS 2027 · Candidature créateur",
      heading: "Merci pour votre candidature.",
      paragraphs: [
        "Bonjour {{firstName}}, nous avons bien reçu votre candidature créateur de contenu pour le BIS 2027.",
        "Nos équipes examineront votre profil et reviendront vers vous."
      ],
      note: "Cette confirmation n'implique pas d'engagement. Nous confirmerons toute collaboration après échange."
    }
  },

  /* ------------------------------ SECURITY / AUTH ------------------------------ */

  {
    key: "auth-email-verify",
    category: "security",
    label: "Vérification d'adresse email",
    description:
      "Envoyé après création de compte pour confirmer l'adresse email.",
    subject: "Confirmez votre adresse email · BIS 2027",
    eyebrow: "BIS 2027 · Sécurité du compte",
    content: {
      eyebrow: "BIS 2027 · Sécurité du compte",
      heading: "Confirmez votre adresse email",
      paragraphs: [
        `Bonjour {{firstName}}, votre compte a bien été créé sur ${new URL(SITE).host}.`,
        "Pour finaliser l'activation, confirmez votre adresse email en cliquant sur le bouton ci-dessous. Ce lien est valable {{expiresInHours}} heures."
      ],
      cta: { label: "Confirmer mon adresse", url: "{{verificationUrl}}" },
      note: "Si vous n'êtes pas à l'origine de cette création, ignorez ce message — aucun compte ne restera actif sans confirmation."
    }
  },
  {
    key: "auth-password-reset",
    category: "security",
    label: "Réinitialisation du mot de passe",
    description:
      "Envoyé quand l'utilisateur demande une réinitialisation du mot de passe.",
    subject: "Réinitialisation de votre mot de passe · BIS 2027",
    eyebrow: "BIS 2027 · Sécurité du compte",
    content: {
      eyebrow: "BIS 2027 · Sécurité du compte",
      heading: "Réinitialisez votre mot de passe",
      paragraphs: [
        "Bonjour {{firstName}}, une demande de réinitialisation de mot de passe a été enregistrée pour ce compte.",
        "Utilisez le bouton ci-dessous pour définir un nouveau mot de passe. Ce lien est valable {{expiresInHours}} heure. Après utilisation, toutes vos sessions actives seront révoquées."
      ],
      cta: { label: "Réinitialiser mon mot de passe", url: "{{resetUrl}}" },
      note: "Si vous n'êtes pas à l'origine de cette demande, ignorez ce message. Votre mot de passe reste inchangé."
    }
  },
  {
    key: "auth-password-changed",
    category: "security",
    label: "Mot de passe modifié",
    description:
      "Notification de sécurité envoyée après un changement de mot de passe réussi.",
    subject: "Votre mot de passe a été modifié · BIS 2027",
    eyebrow: "BIS 2027 · Alerte sécurité",
    content: {
      eyebrow: "BIS 2027 · Alerte sécurité",
      heading: "Votre mot de passe vient d'être modifié",
      paragraphs: [
        "Bonjour {{firstName}}, nous vous confirmons que le mot de passe associé à votre compte BIS 2027 a été modifié.",
        "Toutes les sessions ouvertes ont été déconnectées. Vous devrez vous reconnecter sur vos autres appareils."
      ],
      note: "Si vous n'êtes pas à l'origine de ce changement, contactez immédiatement l'équipe BIS 2027."
    }
  },

  /* ------------------------------ ROOM REGISTRATION ------------------------------ */

  {
    key: "room-registration-free-confirmed",
    category: "room",
    label: "Inscription salle gratuite confirmée",
    description: "Confirmation d'inscription à une salle gratuite.",
    subject: "Inscription confirmée · {{roomName}}",
    eyebrow: "BIS 2027 · Inscription salle",
    content: {
      eyebrow: "BIS 2027 · Inscription salle",
      heading: "Votre inscription à {{roomName}} est confirmée.",
      paragraphs: [
        "Bonjour {{firstName}}, votre place est réservée pour la salle {{roomName}} lors du BIS 2027.",
        "Présentez votre badge digital à l'entrée de la salle le jour J."
      ],
      infoCard: {
        title: "Détails",
        rows: [
          { label: "Salle", value: "{{roomName}}" },
          { label: "Date", value: "{{eventDate}}" },
          { label: "Lieu", value: "{{eventVenue}}" }
        ]
      }
    }
  },
  // Payment-removal Phase 3: `room-registration-pending-payment`,
  // `room-registration-paid`, and `room-registration-refunded` templates
  // are retired. Rooms are FREE-only.
  {
    key: "room-registration-cancelled",
    category: "room",
    label: "Salle · inscription annulée",
    description: "Notification d'annulation d'une inscription salle.",
    subject: "Inscription annulée · {{roomName}}",
    eyebrow: "BIS 2027 · Annulation salle",
    content: {
      eyebrow: "BIS 2027 · Annulation salle",
      heading: "Votre inscription à {{roomName}} a été annulée.",
      paragraphs: [
        "Bonjour {{firstName}}, votre inscription à la salle {{roomName}} a été annulée.",
        "Vous pouvez toujours accéder aux autres espaces du BIS 2027 selon votre pass."
      ]
    }
  },

  /* ------------------------------ CONTACT / SYSTEM ------------------------------ */

  {
    key: "contact-form-relay",
    category: "contact",
    label: "Formulaire de contact · relais",
    description:
      "Relais interne d'une soumission du formulaire de contact vers l'équipe.",
    subject: "[Contact BIS 2027] {{contactSubject}}",
    eyebrow: "BIS 2027 · Contact",
    content: {
      eyebrow: "BIS 2027 · Contact",
      heading: "Nouveau message du formulaire de contact",
      paragraphs: [
        "Un nouveau message a été soumis via le formulaire de contact du site.",
        "{{contactMessage}}"
      ],
      infoCard: {
        title: "Expéditeur",
        rows: [
          { label: "Nom", value: "{{contactName}}" },
          { label: "Email", value: "{{contactEmail}}" },
          { label: "Organisation", value: "{{contactOrganization}}" },
          { label: "Motif", value: "{{contactReason}}" },
          { label: "Sujet", value: "{{contactSubject}}" }
        ]
      }
    }
  },
  {
    key: "admin-test-email",
    category: "system",
    label: "Email de test SMTP",
    description:
      "Envoyé depuis la page d'administration SMTP pour vérifier l'infrastructure.",
    subject: "[Test] Configuration email BIS 2027",
    eyebrow: "BIS 2027 · Diagnostic",
    content: {
      eyebrow: "BIS 2027 · Diagnostic",
      heading: "Test d'envoi SMTP réussi.",
      paragraphs: [
        "Bonjour, ce message a été envoyé par {{adminName}} depuis la console d'administration BIS 2027 pour valider la configuration SMTP.",
        "Émis à : {{issuedAt}}."
      ],
      note: "Ce message est un test technique. Aucune action n'est requise."
    }
  },
  {
    key: "digest-daily",
    category: "system",
    label: "Rapport quotidien (super admins)",
    description:
      "Rapport automatique envoyé aux super administrateurs (statistiques d'inscription, candidatures, accès, santé du système).",
    subject: "[BIS 2027] {{reportTitle}} — {{periodLabel}}",
    eyebrow: "BIS 2027 · Rapport",
    content: {
      eyebrow: "BIS 2027 · {{reportTitle}}",
      heading: "Rapport quotidien",
      paragraphs: [
        "{{periodLabel}}",
        "INSCRIPTIONS\n{{sectionRegistrations}}",
        "CANDIDATURES ET CONTACT\n{{sectionApplications}}",
        "ACCÈS ET BADGES\n{{sectionAccess}}",
        "SANTÉ DU SYSTÈME\n{{sectionHealth}}",
        "ALERTES\n{{sectionAlerts}}"
      ],
      infoCard: {
        title: "Chiffres clés",
        rows: [
          { label: "Nouveaux inscrits", value: "{{statNewRegistrants}}" },
          { label: "… via l'application", value: "{{statNewViaApp}}" },
          { label: "… via le site web", value: "{{statNewViaWeb}}" },
          { label: "… canal non déterminé", value: "{{statNewUnknown}}" },
          { label: "Nouveaux comptes", value: "{{statNewAccounts}}" },
          { label: "Comptes vérifiés", value: "{{statVerifiedAccounts}}" },
          { label: "Total inscrits", value: "{{statTotalRegistrants}}" },
          { label: "… dont application", value: "{{statTotalViaApp}}" },
          { label: "… dont site web", value: "{{statTotalViaWeb}}" },
          { label: "… dont non déterminé", value: "{{statTotalUnknown}}" },
          { label: "Check-ins", value: "{{statCheckins}}" }
        ]
      },
      cta: { label: "Ouvrir le tableau de bord", url: "{{adminUrl}}" },
      note: "Rapport automatique réservé aux super administrateurs. Les chiffres sont calculés sur le fuseau horaire d'Alger."
    }
  },
  {
    key: "digest-weekly",
    category: "system",
    label: "Rapport hebdomadaire (super admins)",
    description:
      "Rapport automatique envoyé aux super administrateurs (statistiques d'inscription, candidatures, accès, santé du système).",
    subject: "[BIS 2027] {{reportTitle}} — {{periodLabel}}",
    eyebrow: "BIS 2027 · Rapport",
    content: {
      eyebrow: "BIS 2027 · {{reportTitle}}",
      heading: "Rapport hebdomadaire",
      paragraphs: [
        "{{periodLabel}}",
        "INSCRIPTIONS\n{{sectionRegistrations}}",
        "CANDIDATURES ET CONTACT\n{{sectionApplications}}",
        "ACCÈS ET BADGES\n{{sectionAccess}}",
        "JOUR PAR JOUR\n{{sectionDaily}}",
        "SANTÉ DU SYSTÈME\n{{sectionHealth}}",
        "ALERTES\n{{sectionAlerts}}"
      ],
      infoCard: {
        title: "Chiffres clés",
        rows: [
          { label: "Nouveaux inscrits", value: "{{statNewRegistrants}}" },
          { label: "… via l'application", value: "{{statNewViaApp}}" },
          { label: "… via le site web", value: "{{statNewViaWeb}}" },
          { label: "… canal non déterminé", value: "{{statNewUnknown}}" },
          { label: "Nouveaux comptes", value: "{{statNewAccounts}}" },
          { label: "Comptes vérifiés", value: "{{statVerifiedAccounts}}" },
          { label: "Total inscrits", value: "{{statTotalRegistrants}}" },
          { label: "… dont application", value: "{{statTotalViaApp}}" },
          { label: "… dont site web", value: "{{statTotalViaWeb}}" },
          { label: "… dont non déterminé", value: "{{statTotalUnknown}}" },
          { label: "Check-ins", value: "{{statCheckins}}" }
        ]
      },
      cta: { label: "Ouvrir le tableau de bord", url: "{{adminUrl}}" },
      note: "Rapport automatique réservé aux super administrateurs. Les chiffres sont calculés sur le fuseau horaire d'Alger."
    }
  }
];

/**
 * Serialize the template body content back into plain text so it can be
 * shown in the composer's textarea (the admin edits the paragraphs).
 */
export function templateBodyToText(t: EmailTemplate): string {
  return t.content.paragraphs.join("\n\n");
}

/**
 * Compose an EmailContent for a given template, replacing its paragraphs
 * with the admin's edited text. Header/footer/infoCard/CTA/signature come
 * from the template so the shell stays branded even after edits.
 */
export function composeEmailContent({
  template,
  bodyText
}: {
  template?: EmailTemplate;
  bodyText: string;
}): EmailContent {
  const paragraphs = bodyText
    .split(/\n{2,}/) // blank line separates paragraphs
    .map((p) => p.replace(/^\s+|\s+$/g, ""))
    .filter((p) => p.length > 0);

  if (!template) {
    // Blank / custom — still get the BIS shell, but no info-card / CTA.
    return {
      eyebrow: "BIS 2027",
      paragraphs
    };
  }

  return {
    eyebrow: template.content.eyebrow,
    heading: template.content.heading,
    paragraphs,
    infoCard: template.content.infoCard,
    cta: template.content.cta,
    note: template.content.note,
    ticketBlock: template.content.ticketBlock
  };
}
