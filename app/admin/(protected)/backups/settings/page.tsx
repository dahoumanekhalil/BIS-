import Link from "next/link";
import { requirePermission } from "@/lib/admin/auth";
import { canWithOverrides } from "@/lib/admin/rbac";
import { AdminHeader } from "@/components/admin/header";
import { backupConfigStatus } from "@/lib/backup/config";
import { getScheduleAction } from "../actions";
import { ScheduleForm } from "./_ui/schedule-form";
import { ManualRetentionButton } from "../_ui/action-buttons";
import { loadDriveSubsystemSnapshot } from "../replication/query";
import { BootstrapDriveFolderButton } from "../replication/_ui/action-buttons";

export const dynamic = "force-dynamic";

// ─── Presentational helpers ────────────────────────────────────────────────

/**
 * Categorical status pill for the Drive subsystem's flag/credentials/
 * folder/reachable labels. `OK` / `ENABLED` render positively; explicit
 * informational states (`DISABLED`, `NOT_CHECKED`, `NOT_BOOTSTRAPPED`)
 * render neutrally; anything else renders as a warning. NEVER receives
 * a folder id, token, or free-form text — only enum labels.
 */
function StatusChip({ label, state }: { label: string; state: string }) {
  const positive = state === "OK" || state === "ENABLED";
  const informational =
    state === "NOT_CHECKED" ||
    state === "DISABLED" ||
    state === "NOT_BOOTSTRAPPED";
  return (
    <li
      className={`inline-flex items-center justify-between gap-2 rounded-btn border px-3 py-1.5 text-[11.5px] font-semibold ${
        positive
          ? "border-lime/40 bg-lime/10 text-ink"
          : informational
            ? "border-line bg-white text-ink/70"
            : "border-amber-200 bg-amber-50 text-amber-900"
      }`}
    >
      <span className="uppercase tracking-[0.14em] text-[10px] text-ink/60">
        {label}
      </span>
      <span className="font-mono">{state}</span>
    </li>
  );
}

/**
 * Numbered section header. Uses a tone-coded numeric anchor + subtle
 * label + display heading + description, following the pattern
 * established by the main `/admin/settings` hub.
 */
function SectionHeader({
  step,
  eyebrow,
  title,
  description,
  tone = "cobalt",
  anchor,
  meta
}: {
  step: number;
  eyebrow: string;
  title: string;
  description: string;
  tone?: "cobalt" | "lime" | "warn";
  anchor: string;
  meta?: React.ReactNode;
}) {
  const badge =
    tone === "lime"
      ? "bg-lime/25 text-ink"
      : tone === "warn"
        ? "bg-amber-100 text-amber-900"
        : "bg-cobalt/10 text-cobalt";
  return (
    <div
      id={anchor}
      className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between"
    >
      <div className="flex items-start gap-3">
        <span
          className={`mt-[2px] inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[12px] font-bold tabular-nums ${badge}`}
          aria-hidden
        >
          {step}
        </span>
        <div>
          <p className="text-[10.5px] font-bold uppercase tracking-[0.24em] text-ink/50">
            {eyebrow}
          </p>
          <h2 className="mt-1 font-display text-[20px] font-black tracking-tight text-ink">
            {title}
          </h2>
          <p className="mt-1 max-w-2xl text-[13px] leading-relaxed text-ink/65">
            {description}
          </p>
        </div>
      </div>
      {meta && <div className="shrink-0 sm:pt-1">{meta}</div>}
    </div>
  );
}

/** Small text link anchoring back to the top of the page. */
function BackToTop({ anchor }: { anchor: string }) {
  return (
    <a
      href={`#${anchor}`}
      className="text-[11px] font-semibold text-ink/40 hover:text-cobalt"
    >
      ↑ Retour
    </a>
  );
}

// ─── Page ──────────────────────────────────────────────────────────────────

export default async function BackupSettingsPage() {
  const { user } = await requirePermission("backup.settings");
  const [result, driveSnapshot, canReplicationSettings, canReplicationView] =
    await Promise.all([
      getScheduleAction(),
      loadDriveSubsystemSnapshot(),
      canWithOverrides(user.role, "backup.replication.settings"),
      canWithOverrides(user.role, "backup.replication.view")
    ]);
  const config = backupConfigStatus();

  if (!result.ok) {
    return (
      <>
        <AdminHeader user={user} title="Paramètres" subtitle="Sauvegardes" />
        <div className="p-6">
          <div
            role="alert"
            className="rounded-card border border-red-200 bg-red-50 p-4 text-[13px] text-red-900"
          >
            <p className="font-semibold">
              Impossible de charger les paramètres.
            </p>
            <p className="mt-1">
              {result.publicMessage}
              <br />
              <span className="font-mono text-[11px]">
                Op {result.operationId}
              </span>
            </p>
          </div>
        </div>
      </>
    );
  }

  const localReady =
    config.encryptionKey === "OK" &&
    config.storageDir === "OK" &&
    config.tickSecret === "OK";

  return (
    <>
      <AdminHeader user={user} title="Paramètres" subtitle="Sauvegardes" />

      <div className="space-y-8 p-6" id="top">
        {/* ─── Hero: quick summary + inline navigation ─────────────── */}
        <section className="rounded-[20px] border border-line bg-white p-6">
          <div className="flex flex-col gap-5 lg:flex-row lg:items-start lg:justify-between">
            <div>
              <p className="text-[10.5px] font-bold uppercase tracking-[0.24em] text-cobalt">
                Configuration
              </p>
              <h1 className="mt-2 font-display text-[26px] font-black tracking-tight text-ink">
                Sauvegardes &amp; restauration
              </h1>
              <p className="mt-2 max-w-3xl text-[13.5px] leading-relaxed text-ink/65">
                Le planificateur crée périodiquement une sauvegarde
                chiffrée. La réplication Google Drive expédie la copie
                chiffrée vers un stockage indépendant. Les deux états
                sont affichés séparément : une panne distante ne peut
                jamais dégrader le statut d&apos;une sauvegarde locale
                vérifiée.
              </p>
              <div className="mt-4 flex flex-wrap gap-2">
                <SummaryPill
                  positive={localReady}
                  positiveLabel="Sauvegardes locales prêtes"
                  negativeLabel="Configuration locale incomplète"
                />
                <SummaryPill
                  positive={result.enabled}
                  positiveLabel={`Planificateur · ${result.frequencyHours}h`}
                  negativeLabel="Planificateur désactivé"
                />
                {canReplicationView && (
                  <SummaryPill
                    positive={driveSnapshot.ready}
                    positiveLabel="Google Drive prêt"
                    negativeLabel={
                      driveSnapshot.status.flag === "DISABLED"
                        ? "Google Drive désactivé"
                        : "Google Drive : configuration incomplète"
                    }
                    neutral={driveSnapshot.status.flag === "DISABLED"}
                  />
                )}
              </div>
            </div>
            <nav
              aria-label="Sections des paramètres"
              className="flex shrink-0 flex-wrap gap-2 lg:flex-col lg:gap-1"
            >
              <QuickLink href="#planificateur" label="Planificateur" step={1} />
              <QuickLink href="#retention" label="Rétention" step={2} />
              {canReplicationView && (
                <QuickLink href="#drive" label="Google Drive" step={3} />
              )}
              <QuickLink
                href="#automation"
                label="Automatisation cron"
                step={canReplicationView ? 4 : 3}
              />
            </nav>
          </div>
        </section>

        {/* ─── Section 1 · Planificateur ────────────────────────────── */}
        <section className="rounded-[20px] border border-line bg-white p-6">
          <SectionHeader
            step={1}
            eyebrow="Automatisation"
            title="Planificateur"
            description="Configurer la fréquence des sauvegardes automatiques et la politique de rétention. Les modifications sont auditées."
            anchor="planificateur"
            tone="cobalt"
            meta={
              <span
                className={`inline-flex items-center rounded-full px-3 py-1 text-[11px] font-semibold ${
                  result.enabled
                    ? "bg-cobalt/10 text-cobalt"
                    : "bg-ink/10 text-ink/60"
                }`}
              >
                {result.enabled
                  ? `Activé · toutes les ${result.frequencyHours}h`
                  : "Désactivé"}
              </span>
            }
          />
          <div className="mt-5 border-t border-line pt-5">
            <ScheduleForm
              initial={{
                enabled: result.enabled,
                frequencyHours: result.frequencyHours,
                retentionCount: result.retentionCount,
                retentionAgeDays: result.retentionAgeDays
              }}
            />
          </div>
          <div className="mt-4 flex justify-end">
            <BackToTop anchor="top" />
          </div>
        </section>

        {/* ─── Section 2 · Rétention manuelle ────────────────────────── */}
        <section className="rounded-[20px] border border-line bg-white p-6">
          <SectionHeader
            step={2}
            eyebrow="Cycle de vie"
            title="Rétention manuelle"
            description="Lance un cycle de prune immédiat. Ne supprime jamais la dernière sauvegarde COMPLETED/VERIFIED ni un instantané référencé par une restauration en cours."
            anchor="retention"
            tone="cobalt"
          />
          <div className="mt-5 flex flex-col gap-4 border-t border-line pt-5 sm:flex-row sm:items-center sm:justify-between">
            <dl className="grid grid-cols-2 gap-x-6 gap-y-2 text-[12.5px] sm:grid-cols-3">
              <div>
                <dt className="text-[10.5px] font-bold uppercase tracking-[0.18em] text-ink/45">
                  Cible conservée
                </dt>
                <dd className="mt-1 font-mono tabular-nums">
                  {result.retentionCount}
                </dd>
              </div>
              <div>
                <dt className="text-[10.5px] font-bold uppercase tracking-[0.18em] text-ink/45">
                  Âge maximum
                </dt>
                <dd className="mt-1 font-mono tabular-nums">
                  {result.retentionAgeDays === 0
                    ? "illimité"
                    : `${result.retentionAgeDays} j`}
                </dd>
              </div>
              <div>
                <dt className="text-[10.5px] font-bold uppercase tracking-[0.18em] text-ink/45">
                  Plancher de sécurité
                </dt>
                <dd className="mt-1 font-mono tabular-nums">1 minimum</dd>
              </div>
            </dl>
            <div className="shrink-0">
              <ManualRetentionButton />
            </div>
          </div>
          <div className="mt-4 flex justify-end">
            <BackToTop anchor="top" />
          </div>
        </section>

        {/* ─── Section 3 · Google Drive ──────────────────────────────── */}
        {canReplicationView && (
          <section className="rounded-[20px] border border-line bg-white p-6">
            <SectionHeader
              step={3}
              eyebrow="Réplication distante"
              title="Google Drive"
              description="État de la copie chiffrée hors-site. Aucun secret (client secret, refresh token, access token, folder id) n'est jamais affiché ici."
              anchor="drive"
              tone={
                driveSnapshot.ready
                  ? "lime"
                  : driveSnapshot.status.flag === "DISABLED"
                    ? "cobalt"
                    : "warn"
              }
              meta={
                <span
                  className={`inline-flex items-center rounded-full px-3 py-1 text-[11px] font-semibold ${
                    driveSnapshot.ready
                      ? "bg-lime/25 text-ink"
                      : driveSnapshot.status.flag === "DISABLED"
                        ? "bg-ink/10 text-ink/70"
                        : "bg-amber-100 text-amber-900"
                  }`}
                >
                  {driveSnapshot.ready
                    ? "Prête"
                    : driveSnapshot.status.flag === "DISABLED"
                      ? "Désactivée"
                      : "Configuration incomplète"}
                </span>
              }
            />

            <div className="mt-5 border-t border-line pt-5 space-y-5">
              <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                <StatusChip label="Flag" state={driveSnapshot.status.flag} />
                <StatusChip
                  label="Credentials"
                  state={driveSnapshot.status.credentials}
                />
                <StatusChip
                  label="Dossier"
                  state={driveSnapshot.status.folder}
                />
                <StatusChip
                  label="Accessibilité"
                  state={driveSnapshot.status.reachable}
                />
              </ul>

              <dl className="grid gap-x-6 gap-y-3 text-[12.5px] sm:grid-cols-2 lg:grid-cols-3">
                <div>
                  <dt className="text-[10.5px] font-bold uppercase tracking-[0.18em] text-ink/45">
                    Nom du dossier
                  </dt>
                  <dd className="mt-1 font-mono break-words">
                    {driveSnapshot.folderName}
                  </dd>
                </div>
                <div>
                  <dt className="text-[10.5px] font-bold uppercase tracking-[0.18em] text-ink/45">
                    Initialisé
                  </dt>
                  <dd className="mt-1">
                    {driveSnapshot.bootstrapped
                      ? driveSnapshot.bootstrappedAt
                        ? new Intl.DateTimeFormat("fr-FR", {
                            dateStyle: "medium",
                            timeStyle: "short"
                          }).format(new Date(driveSnapshot.bootstrappedAt))
                        : "oui"
                      : (
                        <span className="text-amber-900">
                          non — exécuter{" "}
                          <code className="font-mono text-[11.5px]">
                            scripts/backup-drive-bootstrap.ts
                          </code>
                        </span>
                      )}
                  </dd>
                </div>
                <div>
                  <dt className="text-[10.5px] font-bold uppercase tracking-[0.18em] text-ink/45">
                    Dernière réconciliation
                  </dt>
                  <dd className="mt-1">
                    {driveSnapshot.lastReconciledAt
                      ? new Intl.DateTimeFormat("fr-FR", {
                          dateStyle: "medium",
                          timeStyle: "short"
                        }).format(new Date(driveSnapshot.lastReconciledAt))
                      : "—"}
                  </dd>
                </div>
              </dl>

              {canReplicationSettings ? (
                <div className="rounded-btn border border-line bg-ink/[0.02] p-4">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    <p className="max-w-lg text-[12.5px] text-ink/70">
                      La redécouverte cherche le dossier via son marker
                      Drive et met à jour la ligne de configuration. Elle
                      ne crée aucun nouveau dossier — la première
                      initialisation reste le domaine du script CLI
                      opérateur.
                    </p>
                    <div className="shrink-0">
                      <BootstrapDriveFolderButton />
                    </div>
                  </div>
                </div>
              ) : (
                <div className="rounded-btn border border-line bg-ink/[0.02] px-4 py-3 text-[12px] text-ink/55">
                  Permission requise pour lancer la redécouverte :{" "}
                  <code className="font-mono">
                    backup.replication.settings
                  </code>
                  .
                </div>
              )}
            </div>
            <div className="mt-4 flex justify-end">
              <BackToTop anchor="top" />
            </div>
          </section>
        )}

        {/* ─── Section 4 · Cron externe ──────────────────────────────── */}
        <section className="rounded-[20px] border border-line bg-white p-6">
          <SectionHeader
            step={canReplicationView ? 4 : 3}
            eyebrow="Infrastructure"
            title="Automatisation cron"
            description="Le planificateur et le worker de réplication sont déclenchés par un cron externe. La comparaison de secret est en temps constant côté serveur."
            anchor="automation"
            tone="cobalt"
          />
          <div className="mt-5 grid gap-3 border-t border-line pt-5 text-[12.5px] md:grid-cols-2">
            <div className="rounded-btn border border-line bg-white p-4">
              <p className="text-[10.5px] font-bold uppercase tracking-[0.18em] text-ink/45">
                Sauvegarde locale
              </p>
              <p className="mt-2 font-mono text-[12px] text-ink/80">
                POST{" "}
                <code className="font-mono">
                  /api/internal/backup/tick
                </code>
              </p>
              <p className="mt-2 text-[11.5px] text-ink/55">
                Header{" "}
                <code className="font-mono">x-internal-secret</code> =
                valeur de{" "}
                <code className="font-mono">
                  INTERNAL_BACKUP_TICK_SECRET
                </code>
                .
              </p>
            </div>
            <div className="rounded-btn border border-line bg-white p-4">
              <p className="text-[10.5px] font-bold uppercase tracking-[0.18em] text-ink/45">
                Réplication Google Drive
              </p>
              <p className="mt-2 font-mono text-[12px] text-ink/80">
                POST{" "}
                <code className="font-mono">
                  /api/internal/backup/replicate/tick
                </code>
              </p>
              <p className="mt-2 text-[11.5px] text-ink/55">
                Même header, même secret. Une cadence externe distincte
                est recommandée.
              </p>
            </div>
          </div>
          <div className="mt-4 flex items-center justify-between">
            <Link
              href="/admin/audit-log?entity=BackupSchedule"
              className="text-[11.5px] font-semibold text-cobalt hover:underline"
            >
              Voir le journal d&apos;audit du planificateur →
            </Link>
            <BackToTop anchor="top" />
          </div>
        </section>
      </div>
    </>
  );
}

function SummaryPill({
  positive,
  positiveLabel,
  negativeLabel,
  neutral
}: {
  positive: boolean;
  positiveLabel: string;
  negativeLabel: string;
  neutral?: boolean;
}) {
  const cls = positive
    ? "bg-lime/25 text-ink"
    : neutral
      ? "bg-ink/10 text-ink/70"
      : "bg-amber-100 text-amber-900";
  return (
    <span
      className={`inline-flex items-center gap-2 rounded-full px-3 py-1 text-[11px] font-semibold ${cls}`}
    >
      <span
        aria-hidden
        className={`h-1.5 w-1.5 rounded-full ${
          positive ? "bg-ink" : neutral ? "bg-ink/40" : "bg-amber-500"
        }`}
      />
      {positive ? positiveLabel : negativeLabel}
    </span>
  );
}

function QuickLink({
  href,
  label,
  step
}: {
  href: string;
  label: string;
  step: number;
}) {
  return (
    <a
      href={href}
      className="inline-flex items-center gap-2 rounded-btn border border-line bg-white px-3 py-1.5 text-[11.5px] font-semibold text-ink transition-colors hover:border-cobalt/40 hover:text-cobalt"
    >
      <span
        aria-hidden
        className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-cobalt/10 text-[9.5px] font-bold text-cobalt tabular-nums"
      >
        {step}
      </span>
      {label}
    </a>
  );
}
