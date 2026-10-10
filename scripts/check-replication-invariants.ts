// CI invariant guard for the Google Drive replication tree.
//
// Companion to docs/BACKUP_GOOGLE_DRIVE_IMPLEMENTATION_PLAN.md §M.2:
//
//   > Every `lib/backup/replication/*.ts` file starts with a comment
//   > declaring the invariant, plus a hand-crafted eslint rule (or a
//   > grep-based `scripts/check-replication-invariants.ts` in CI) that
//   > fails if `prisma.backup.update` appears in any file under
//   > `lib/backup/replication/`.
//
// PART 1 (§M.2) refuses ANY call that would REGRESS or MUTATE a local
// Backup row from inside the replication tree (lib/backup/replication/**,
// recursively, on the TypeScript AST) — the whole point of §M is that a
// Google Drive failure can never invalidate a successfully verified local
// Backup. A single documented exception is permitted for
// `restore-remote.ts`: per §N.3 step 5, remote restore INSERTS a
// brand-new `Backup` row (via `prisma.backup.create`) for a backupId
// that has no local counterpart. Refused everywhere else in the tree:
// any non-read `backup` delegate method (any formatting / element
// access / destructuring), raw SQL that writes the "Backup" table, and
// nested writes through a `backup:` relation field.
//
// PART 2 (R-2 / CL-1) — BackupReplication write discipline, on the
// TypeScript AST of every production source file in the repository
// (.ts / .tsx / .js / .jsx / .mjs / .cjs under every top-level directory
// and the root, except node_modules, dot-directories, docs, public,
// backups, *.test.* and scripts/test-support/**):
//   2a. Every `<expr>.backupReplication.<method>(…)` call (any receiver,
//       any formatting, also `["method"]` element access) is classified.
//       Read methods are allowed everywhere. Every mutating method must
//       be on the allow-list below for its file AND its enclosing named
//       function; an unknown method fails.
//   2b. A `backupReplication` delegate obtained any other way (element
//       access by string, aliasing `const d = x.backupReplication`, a
//       computed `[name]` delegate) fails.
//   2c. Every string / template literal that mutates the
//       "BackupReplication" table in SQL (UPDATE / DELETE / INSERT /
//       TRUNCATE / ALTER / DROP / LOCK, case-insensitive, optionally
//       schema-qualified or unquoted) must be on the raw-SQL allow-list
//       for its file AND enclosing function. The worker's UPDATEs must
//       additionally be set-based on rows they lock themselves
//       (`FOR UPDATE … SKIP LOCKED` in the same statement), and there
//       must be exactly three of them (claim, watchdog, rehydrate).
//   2d. `$executeRawUnsafe` / `$queryRawUnsafe` are refused in lib/** and
//       app/**, and in any scripts/** file that names BackupReplication.
//   2e. Every `updateReplicationRowFenced(…)` call passes an expectation
//       of the form required by its file (owner token in the uploader
//       and worker, the read COMPLETED state in verify / reconcile, a
//       status + attemptCount compare-and-set in the retry service).
//   2f. BackupReplication is not in MODEL_ORDER / DROP_ORDER, so the
//       restore's generic per-model delegate loop can never touch it.
//   2g. No nested relation write through `Backup.replications`
//       (`replications: { create | update | delete | upsert | set | … }`,
//       or a non-literal `replications:` value inside a `data:` object).
//   2h. The delegate is never obtained indirectly: no destructuring
//       (`const { backupReplication } = prisma`, renamed or not) and no
//       string reference `"backupReplication"` outside a type position
//       (e.g. `Reflect.get(prisma, "backupReplication")`).
//   2i. The mutating fence primitives are imported only by name (no
//       alias, namespace, default, re-export or dynamic import of
//       fence.ts) and only by the files allowed to call them.
//   2j. SQL text is matched with comments stripped; TRUNCATE, MERGE and
//       COPY on "BackupReplication" and any TRUNCATE … CASCADE / DROP …
//       CASCADE are refused everywhere.
//   2k. Things that can rewrite or add writes behind the reviewed code
//       are refused in production sources: Prisma `$use` / `$extends`,
//       object keys `backupReplication` / `$allModels` / `$allOperations`,
//       SQL `CREATE [OR REPLACE] TRIGGER | RULE | FUNCTION | PROCEDURE |
//       [TEMP|MATERIALIZED|…] VIEW`, Unicode-escaped SQL identifiers
//       (`U&"…"`), dynamic SQL (`EXECUTE`, except the one reviewed
//       constant statement in restore-target.ts), `Prisma.raw`, a bare
//       `"BackupReplication"` identifier fragment, and the test monitor's
//       exemption flag; `Prisma.raw` / `Prisma.Sql` / `sqltag` under any
//       binding of the Prisma namespace, and `Prisma.sql` / `join`
//       fragments naming the table. Table forms accept `IF EXISTS`; any
//       DROP / ALTER / CREATE naming the table, ATTACH PARTITION and
//       INHERIT are refused. SQL is checked both as written and with
//       comments removed by a quote-aware lexer.
//   2l. A production source may not import / require a path the scan
//       excludes (`*.test.*`, scripts/test-support, docs, public, backups).
//   Pinning (2a / 2c) matches the NEAREST named enclosing function and
//   requires it to be declared at the top level of its file, so a nested
//   function re-using a reviewed name is not accepted.
//
// WHAT THIS PROVES: no production source file contains any of the
// RECOGNISED BackupReplication write forms (2a–2k: delegate methods,
// indirect delegates, raw SQL, nested relation writes, fence-primitive
// imports, client extensions / middleware, DDL that adds triggers or
// rules) outside the reviewed entry points, each pinned to its top-level
// function (fence.ts CAS + FAILED-retry re-key, the worker's enqueue /
// self-heal inserts and its three row-locking SQL UPDATEs, the uploader's
// read-or-create, the restore carry-over), and every post-read write goes
// through the fence with the expectation shape its file requires. It is a
// syntactic guard: it does not prove the absence of write forms it does
// not recognise (see below).
//
// WHAT IT CANNOT PROVE (covered by the race / worker / uploader suites
// and their mutation tests, not by this script):
//   * that a fenced expectation is semantically the right one at run
//     time (2e checks the shape of the argument, not its values);
//   * calls through an untyped `any` receiver whose property chain does
//     not literally contain `backupReplication` (e.g. a delegate name built
//     at run time from concatenated strings), or SQL / identifiers
//     assembled at run time from fragments that are not themselves a
//     recognised form (e.g. `"Backup" + "Replication"`, `format()` with a
//     computed identifier inside the one allowed EXECUTE);
//   * that a reviewed function is only reached from where it should be
//     (calls are pinned per file / enclosing function, not by call graph);
//   * writes reached through the FK `BackupReplication.backupId → Backup.id`
//     `ON UPDATE CASCADE`: an UPDATE of `Backup.id` would rewrite
//     `backupId`. Backup ids are never updated by the application, and
//     Part 1 forbids Backup writes in the replication tree, but this
//     script does not prove it for the rest of the code base;
//   * Part 1 aliasing / destructuring detection recognises a client by
//     its receiver name (`prisma`, `tx`, `client`, `db`, `defaultPrisma`);
//     a delegate taken from a differently-named receiver is caught only
//     when one of its mutating methods is referenced by name;
//   * writes from outside this repository's source (psql, triggers,
//     other services) and code in *.test.ts / scripts/test-support/**;
//   * that the state TRANSITIONS are legal at run time — that is checked
//     dynamically by scripts/test-support/replication-transition-monitor.ts
//     (an UPDATE trigger) in the ownership and restore-race suites, and
//     only for the paths those suites execute.
//
// STATUS — BEST-EFFORT, NOT COMPLETE (owner decision, R-2 close-out):
// this guard is defense-in-depth. The real protection is the runtime fence
// (fence.ts: owner token + attemptCount compare-and-set, restore table
// lock + re-key), confirmed by the ownership / race suites and their
// mutants. Each review pass found further LITERAL forms a determined
// author could use to slip a write past this syntactic scan; the nine
// still open after review #5 are ACCEPTED as known limitations, not bugs:
//   1. a dollar-quoted SQL body that confuses the comment-stripping lexer;
//   2. database-qualified table names (`db.public."BackupReplication"`);
//   3-5. further `Prisma.sql` / namespace-binding / `fence.js`-extension
//      import forms not on the recognised list;
//   6. computed object keys that build `backupReplication` at run time;
//   7-8. `$executeRawUnsafe` / `$extends` reached through destructuring;
//   9. other dynamic-import spellings.
// None of these occur in the code base today; code review remains the
// control for intentionally obfuscated writes. Do not describe this script
// as proving the absence of BackupReplication writes.
//
// Usage:
//   npx tsx scripts/check-replication-invariants.ts
//
// Exit code 0 → no RECOGNISED violation found (best-effort; see STATUS).
// Exit code 1 → a recognised violation; the offending
// file + line is printed.

import { promises as fs } from "node:fs";
import path from "node:path";
import ts from "typescript";

export const REPO_ROOT = path.resolve(__dirname, "..");
const REPLICATION_DIR = path.resolve(REPO_ROOT, "lib", "backup", "replication");

type Violation = {
  file: string;
  line: number;
  snippet: string;
  reason: string;
};

// ─── PART 1 (§M.2) ─────────────────────────────────────────────────────────

// The single allow-list exception (§N.3 step 5).
const ALLOWED_CREATE_FILES = new Set<string>([
  path.resolve(REPLICATION_DIR, "restore-remote.ts")
]);

const BACKUP_WRITE_METHODS = new Set([
  "create", "createMany", "createManyAndReturn", "update", "updateMany",
  "updateManyAndReturn", "upsert", "delete", "deleteMany"
]);
const BACKUP_READ_METHODS = new Set([
  "findUnique", "findUniqueOrThrow", "findFirst", "findFirstOrThrow",
  "findMany", "count", "aggregate", "groupBy"
]);
// Raw SQL writing the "Backup" table itself (not "BackupReplication" etc.).
const BACKUP_SQL_WRITE_RE =
  /\b(UPDATE|DELETE\s+FROM|INSERT\s+INTO|TRUNCATE(?:\s+TABLE)?|MERGE\s+INTO|ALTER\s+TABLE|DROP\s+TABLE|COPY)\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:"?public"?\s*\.\s*)?"?Backup"?(?![A-Za-z0-9_])/gi;

export function scanBackupMutators(filePath: string, source: string): Violation[] {
  const violations: Violation[] = [];
  const allowCreate = ALLOWED_CREATE_FILES.has(filePath);
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const at = (n: ts.Node, reason: string) => {
    const { line } = sf.getLineAndCharacterOfPosition(n.getStart(sf));
    violations.push({ file: filePath, line: line + 1, snippet: n.getText(sf).replace(/\s+/g, " ").slice(0, 160), reason });
  };
  const name = (n: ts.Node): string | null =>
    ts.isPropertyAccessExpression(n) ? n.name.text
      : ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression) ? n.argumentExpression.text
      : null;
  const keyText = (k: ts.PropertyName | undefined): string | null =>
    k !== undefined && (ts.isIdentifier(k) || ts.isStringLiteralLike(k)) ? k.text : null;
  // A Prisma client / transaction expression (`prisma`, `deps.prisma`, `tx`, …).
  const isClient = (e: ts.Expression): boolean =>
    /(^|\.)(prisma|defaultPrisma|tx|client|db)$/.test(e.getText(sf).replace(/\s+/g, ""));
  const visit = (n: ts.Node) => {
    if ((ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) && name(n) === "backup") {
      const parent = n.parent;
      const method = (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === n ? name(parent) : null;
      const called = method !== null && ts.isCallExpression(parent.parent) && parent.parent.expression === parent;
      // A mutating member is refused whether or not it is called directly
      // (`.call`, `Reflect.apply`, passing it around); any other CALLED
      // non-read method is refused too.
      if (method !== null && (BACKUP_WRITE_METHODS.has(method) || (called && !BACKUP_READ_METHODS.has(method)))) {
        if (!(method === "create" && allowCreate)) {
          at(parent, method === "create"
            ? "Backup.create is only permitted in restore-remote.ts (Plan §N.3 step 5)"
            : `forbidden Backup mutator: .backup.${method}`);
        }
      } else if (method === null && isClient(n.expression)) {
        at(n, "Backup delegate aliased in the replication tree (§M.2)");
      }
    }
    if (ts.isBindingElement(n) && keyText(n.propertyName ?? (ts.isIdentifier(n.name) ? n.name : undefined)) === "backup") {
      const decl = n.parent.parent;
      if (ts.isVariableDeclaration(decl) && decl.initializer !== undefined && isClient(decl.initializer)) {
        at(n, "Backup delegate destructured in the replication tree (§M.2)");
      }
    }
    if (ts.isStringLiteralLike(n) || ts.isTemplateExpression(n)) {
      const raw = ts.isTemplateExpression(n) ? [n.head.text, ...n.templateSpans.map((x) => x.literal.text)].join(" ") : n.text;
      for (const text of sqlViews(raw)) {
        for (const m of text.matchAll(BACKUP_SQL_WRITE_RE)) at(n, `raw SQL write on "Backup" in the replication tree: ${m[1]!.toUpperCase()} (§M.2)`);
        if (/\b(?:DROP|ALTER|CREATE)\b[^;]*"?Backup"?(?![A-Za-z0-9_])|\bATTACH\s+PARTITION\b|\bINHERIT\b/i.test(text)) {
          at(n, "DDL naming \"Backup\" (or partition / inheritance DDL) in the replication tree (§M.2)");
        }
      }
    }
    if (ts.isPropertyAssignment(n) && keyText(n.name) === "backup" && ts.isObjectLiteralExpression(n.initializer)) {
      for (const p of n.initializer.properties) {
        const k = ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) ? keyText(p.name) : null;
        if (k !== null && k !== "connect" && NESTED_WRITE_KEYS.has(k)) at(p, `nested Backup write (${k}) through a relation field (§M.2)`);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return violations;
}

/**
 * SQL text with comments removed by a small lexer that respects '…',
 * E'…' (backslash escapes), "…" and nested block comments; a $tag$
 * delimiter becomes whitespace and its body is lexed as code (2j).
 * Comment markers inside quoted strings are therefore never treated as
 * comments.
 */
function stripSqlComments(text: string): string {
  let out = "";
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i]!;
    const d = text[i + 1];
    if (c === "-" && d === "-") {
      while (i < n && text[i] !== "\n") i++;
      out += " ";
      continue;
    }
    if (c === "/" && d === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (text[i] === "/" && text[i + 1] === "*") { depth++; i += 2; }
        else if (text[i] === "*" && text[i + 1] === "/") { depth--; i += 2; }
        else i++;
      }
      out += " ";
      continue;
    }
    if (c === "'" || c === '"') {
      const backslashEscapes = c === "'" && /[eE]$/.test(out) && !/[A-Za-z0-9_][eE]$/.test(out);
      let j = i + 1;
      while (j < n) {
        if (backslashEscapes && text[j] === "\\") { j += 2; continue; }
        if (text[j] === c) {
          if (text[j + 1] === c) { j += 2; continue; }
          break;
        }
        j++;
      }
      out += text.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === "$") {
      const m = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(text.slice(i, i + 64));
      if (m) {
        out += " ";
        i += m[0].length;
        continue;
      }
    }
    out += c;
    i++;
  }
  return out;
}

/** Both views a SQL rule must check: the raw text and the de-commented text. */
function sqlViews(raw: string): [string, string] {
  return [raw, stripSqlComments(raw)];
}

// ─── PART 2 (R-2 / CL-1) ───────────────────────────────────────────────────

const READ_METHODS = new Set([
  "findUnique",
  "findUniqueOrThrow",
  "findFirst",
  "findFirstOrThrow",
  "findMany",
  "count",
  "aggregate",
  "groupBy"
]);

const rel = (p: string) => path.relative(REPO_ROOT, p).split(path.sep).join("/");

// File (repo-relative) → mutating delegate method → enclosing named
// function(s) it may be called from.
const MUTATION_ALLOW: Record<string, Record<string, readonly string[]>> = {
  // The fence: CAS updates, the FAILED-retry re-key (delete + create).
  "lib/backup/replication/fence.ts": {
    updateMany: ["updateReplicationRowFenced"],
    deleteMany: ["rekeyFailedReplicationRowForRetry"],
    create: ["rekeyFailedReplicationRowForRetry"]
  },
  // Enqueue (create PENDING) and self-heal (createMany PENDING).
  "lib/backup/replication/worker.ts": {
    create: ["enqueueReplicationForBackup"],
    createMany: ["runReplicationWorkerTick"]
  },
  // Direct (test-support) path: read-or-create PENDING, skipDuplicates.
  "lib/backup/replication/uploader.ts": { createMany: ["replicateBackupToDrive"] },
  // Restore carry-over inside the destructive tx (R-1 / R-2).
  "lib/backup/restore.ts": {
    deleteMany: ["applyRestoreDestructively"],
    createMany: ["applyRestoreDestructively"]
  }
};

// File → SQL statement kind → enclosing named function(s).
const RAW_SQL_ALLOW: Record<string, Record<string, readonly string[]>> = {
  // Claim (PENDING → UPLOADING), watchdog, rehydrate — all set-based on
  // rows the statement itself locks, never from an earlier read.
  "lib/backup/replication/worker.ts": {
    UPDATE: ["claimNextReplicationRow", "runReplicationWorkerTick"]
  },
  // Lock-before-snapshot.
  "lib/backup/restore.ts": { LOCK: ["applyRestoreDestructively"] }
};

// Exactly this many raw UPDATE statements on the table per file.
const RAW_UPDATE_COUNT: Record<string, number> = {
  "lib/backup/replication/worker.ts": 3
};

// Prisma helpers that splice unchecked SQL (2k).
const RAW_HELPERS = new Set(["raw", "Sql", "sqltag", "empty"]);

// Prisma nested-write operations (2g). Filters (some / none / every) are reads.
const NESTED_WRITE_KEYS = new Set([
  "create", "createMany", "connectOrCreate", "upsert", "update", "updateMany",
  "delete", "deleteMany", "set", "connect", "disconnect"
]);

// File → named generic delegate helpers (computed access by a
// `BackupModelName`, which 2f proves can never be BackupReplication).
const DELEGATE_HELPERS: Record<string, readonly string[]> = {
  "lib/backup/model-order.ts": ["delegateFor"],
  "lib/backup/restore.ts": ["tableDelegate"]
};

// File → accepted shapes of the 2nd argument of updateReplicationRowFenced.
const FENCE_ARG_RULES: Record<string, (argText: string) => boolean> = {
  "lib/backup/replication/uploader.ts": (a) => /^(owner|ctx\.owner|ownerExpectation\(workerClaim\))$/.test(a),
  "lib/backup/replication/worker.ts": (a) => /^\{\s*\.\.\.ownerExpectation\(workerClaim\),\s*status:\s*"UPLOADING"\s*\}$/.test(a),
  "lib/backup/replication/verify-remote.ts": (a) => a === "expect",
  "lib/backup/replication/reconcile.ts": (a) => a === "expect",
  "lib/backup/replication/service.ts": (a) =>
    /\bid:/.test(a) && /\bstatus:/.test(a) && /\battemptCount:/.test(a),
  "lib/backup/replication/fence.ts": () => true
};

const SQL_MUTATION_RE =
  /\b(UPDATE|DELETE\s+FROM|INSERT\s+INTO|TRUNCATE(?:\s+TABLE)?|MERGE\s+INTO|COPY|ALTER\s+TABLE|DROP\s+TABLE|LOCK(?:\s+TABLE)?)\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:"?public"?\s*\.\s*)?"?BackupReplication"?(?![A-Za-z0-9_])/gi;
// Statements that reach BackupReplication without naming it first (2j).
const SQL_INDIRECT_RE =
  /\b(?:TRUNCATE|DROP|ALTER|CREATE)\b[^;]*?"?BackupReplication"?(?![A-Za-z0-9_])|\b(?:TRUNCATE|DROP)\b[^;]*?\bCASCADE\b|\bATTACH\s+PARTITION\b|\bINHERIT\b/gi;

function sqlKind(match: string): string {
  const head = match.trim().split(/\s+/)[0]!.toUpperCase();
  return ["DELETE", "INSERT", "ALTER", "DROP", "LOCK", "TRUNCATE", "MERGE", "COPY"].includes(head)
    ? head
    : "UPDATE";
}

// Fence primitives that WRITE, and the files allowed to import them (2i).
const FENCE_MODULE_RE = /(^|\/)fence(\.ts)?$/;
const FENCE_IMPORT_ALLOW: Record<string, readonly string[]> = {
  updateReplicationRowFenced: [
    "lib/backup/replication/uploader.ts",
    "lib/backup/replication/worker.ts",
    "lib/backup/replication/verify-remote.ts",
    "lib/backup/replication/reconcile.ts",
    "lib/backup/replication/service.ts"
  ],
  claimReplicationRow: ["lib/backup/replication/uploader.ts"],
  rekeyFailedReplicationRowForRetry: ["lib/backup/replication/service.ts"]
};

export function scanAst(filePath: string, source: string): Violation[] {
  const violations: Violation[] = [];
  const r = rel(filePath);
  const isScript = r.startsWith("scripts/");
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true,
    /\.tsx$/.test(filePath) ? ts.ScriptKind.TSX
      : /\.jsx$/.test(filePath) ? ts.ScriptKind.JSX
      : /\.[cm]?js$/.test(filePath) ? ts.ScriptKind.JS
      : ts.ScriptKind.TS);
  const at = (n: ts.Node, reason: string) => {
    const { line } = sf.getLineAndCharacterOfPosition(n.getStart(sf));
    violations.push({ file: filePath, line: line + 1, snippet: n.getText(sf).replace(/\s+/g, " ").slice(0, 160), reason });
  };
  const allowedMut = MUTATION_ALLOW[r] ?? {};
  const allowedSql = RAW_SQL_ALLOW[r] ?? {};
  const mentionsTable = /BackupReplication/.test(source);
  let rawUpdates = 0;

  // Nearest NAMED enclosing function (declarations, methods, and arrow /
  // function expressions bound to a variable); anonymous callbacks such
  // as `$transaction(async (tx) => …)` are looked through.
  // The nearest named function must be a TOP-LEVEL declaration of the
  // file; a nested (or method) function returns null, so a nested
  // function that re-uses a reviewed name is never accepted.
  const enclosingFunction = (n: ts.Node): string | null => {
    for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
      if (ts.isMethodDeclaration(p)) return null;
      if (ts.isFunctionDeclaration(p) && p.name) {
        return ts.isSourceFile(p.parent) ? p.name.text : null;
      }
      if ((ts.isArrowFunction(p) || ts.isFunctionExpression(p)) && ts.isVariableDeclaration(p.parent) && ts.isIdentifier(p.parent.name)) {
        const stmt = p.parent.parent.parent; // VariableDeclaration → List → VariableStatement
        return stmt !== undefined && ts.isVariableStatement(stmt) && ts.isSourceFile(stmt.parent) ? p.parent.name.text : null;
      }
    }
    return null;
  };
  const allowedIn = (table: Record<string, readonly string[]>, key: string, n: ts.Node): boolean => {
    const fns = Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
    if (fns === undefined) return false;
    const fn = enclosingFunction(n);
    return fn !== null && fns.includes(fn);
  };
  const propText = (name: ts.PropertyName): string | null =>
    ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : null;

  // The generic per-model delegate helpers take `model: BackupModelName`
  // (derived from MODEL_ORDER); 2f proves BackupReplication is not one.
  const helpers = DELEGATE_HELPERS[r] ?? [];
  const insideAllowedDelegateHelper = (n: ts.Node): boolean => {
    for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
      if (ts.isFunctionDeclaration(p) && p.name && helpers.includes(p.name.text)) {
        return p.parameters.some((q) => q.type?.getText(sf) === "BackupModelName");
      }
    }
    return false;
  };

  // Local names bound to the Prisma namespace (`import { Prisma as P }`,
  // `import * as C from "@prisma/client"` → `C.Prisma`).
  const prismaNames = new Set<string>(["Prisma"]);
  const nsNames = new Set<string>();
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteralLike(st.moduleSpecifier) && /^@prisma\/client/.test(st.moduleSpecifier.text)) {
      const nb = st.importClause?.namedBindings;
      if (nb && ts.isNamedImports(nb)) {
        for (const el of nb.elements) if ((el.propertyName ?? el.name).text === "Prisma") prismaNames.add(el.name.text);
      }
      if (nb && ts.isNamespaceImport(nb)) nsNames.add(nb.name.text);
    }
  }
  const isPrismaNs = (e: ts.Expression): boolean => {
    const t = e.getText(sf).replace(/\s+/g, "");
    return prismaNames.has(t) || [...nsNames].some((ns) => t === `${ns}.Prisma` || t === ns);
  };
  const memberName = (n: ts.Node): string | null => {
    if (ts.isPropertyAccessExpression(n)) return n.name.text;
    if (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression)) {
      return n.argumentExpression.text;
    }
    return null;
  };

  const isGuard = r === "scripts/check-replication-invariants.ts";
  const visit = (n: ts.Node) => {
    // 2k: Prisma raw-SQL helpers splice unchecked SQL; no production source
    // needs them. Any binding of the Prisma namespace is followed.
    if (!isGuard && (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) &&
        RAW_HELPERS.has(memberName(n) ?? "") && isPrismaNs(n.expression)) {
      at(n, `Prisma.${memberName(n)} is not allowed in production sources (R-2)`);
    }
    if (!isGuard && ts.isBindingElement(n)) {
      const key = n.propertyName ?? (ts.isIdentifier(n.name) ? n.name : undefined);
      const decl = n.parent.parent;
      if (key !== undefined && (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && RAW_HELPERS.has(key.text) &&
          ts.isVariableDeclaration(decl) && decl.initializer !== undefined && isPrismaNs(decl.initializer)) {
        at(n, `destructured Prisma.${key.text} is not allowed in production sources (R-2)`);
      }
    }
    if (!isGuard && ts.isImportDeclaration(n) && ts.isStringLiteralLike(n.moduleSpecifier) && /^@prisma\/client/.test(n.moduleSpecifier.text)) {
      const nb = n.importClause?.namedBindings;
      if (nb && ts.isNamedImports(nb)) {
        for (const el of nb.elements) {
          if (RAW_HELPERS.has((el.propertyName ?? el.name).text)) at(el, `import of ${(el.propertyName ?? el.name).text} from @prisma/client is not allowed (R-2)`);
        }
      }
    }
    if (!isGuard && ts.isTaggedTemplateExpression(n) && (ts.isPropertyAccessExpression(n.tag) || ts.isElementAccessExpression(n.tag)) &&
        /^(sql|join)$/.test(memberName(n.tag) ?? "") && isPrismaNs(n.tag.expression) && /Backup|Replication/i.test(n.template.getText(sf))) {
      at(n, "a Prisma.sql fragment naming the table is not allowed (R-2)");
    }
    // 2l: production code may not import code the scan excludes.
    if (!isGuard) {
      const spec =
        (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteralLike(n.moduleSpecifier) ? n.moduleSpecifier.text
          : ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === "require")) &&
            n.arguments[0] !== undefined && ts.isStringLiteralLike(n.arguments[0]) ? n.arguments[0].text
          : null;
      if (spec !== null && /\.test(?:\.[cm]?[jt]sx?)?$|(^|\/)test-support(\/|$)|(^|\/|@\/)(docs|public|backups)\//.test(spec)) {
        at(n, `production source imports an excluded (unscanned) path "${spec}" (R-2)`);
      }
    }
    // 2k: client extensions / middleware and model-keyed objects.
    if ((ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) && /^\$(use|extends)$/.test(memberName(n) ?? "")) {
      at(n, `Prisma ${memberName(n)} can rewrite replication writes and is not allowed (R-2)`);
    }
    if ((ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n) || ts.isMethodDeclaration(n)) && !isGuard) {
      const k = propText(n.name);
      // `backupReplication: { … }` / a function value is the per-model
      // extension shape; a plain value (e.g. a row count) is not.
      const shaped =
        ts.isMethodDeclaration(n) ||
        (ts.isPropertyAssignment(n) &&
          (ts.isObjectLiteralExpression(n.initializer) || ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer)));
      if ((k === "backupReplication" && shaped) || k === "$allModels" || k === "$allOperations") {
        at(n, `object key "${k}" (query extension / middleware shape) is not allowed (R-2)`);
      }
    }
    if ((ts.isStringLiteralLike(n) || ts.isTemplateExpression(n)) && !isGuard) {
      for (const text of sqlViews(ts.isTemplateExpression(n)
        ? [n.head.text, ...n.templateSpans.map((x) => x.literal.text)].join(" ")
        : n.text)) {
      if (/\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?(?:TRIGGER|RULE|FUNCTION|PROCEDURE)\b/i.test(text) ||
          /\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:TEMP|TEMPORARY|RECURSIVE|MATERIALIZED)\s+)*VIEW\b/i.test(text)) {
        at(n, "SQL creating a trigger / rule / function / procedure / view is not allowed in production sources (R-2)");
      }
      // Dynamic SQL (EXECUTE inside DO / functions) is refused except for
      // the one reviewed, constant statement (restore-target marker clear).
      if (/\bEXECUTE\b/i.test(text) &&
          !(r === "lib/backup/replication/restore-target.ts" && enclosingFunction(n) === "clearRemoteRestoreTargetMarker")) {
        at(n, "dynamic SQL (EXECUTE) is not allowed outside the reviewed restore-target marker clear (R-2)");
      }
      // The table's quoted identifier on its own (a fragment for
      // Prisma.raw / concatenation) is never a complete reviewed statement.
      if (/^\s*(?:"?public"?\s*\.\s*)?"BackupReplication"\s*$/i.test(text)) {
        at(n, "a bare \"BackupReplication\" SQL identifier fragment is not allowed (R-2)");
      }
      // Test-only transition-monitor exemption flag.
      if (/\br2\.seed\b/i.test(text)) at(n, "the test transition-monitor exemption flag is not allowed in production sources (R-2)");
      if (/\bU&"/i.test(text)) at(n, "Unicode-escaped SQL identifier (U&\"…\") is not allowed (R-2)");
      }
    }
    // 2h: indirect delegate access.
    if (ts.isBindingElement(n)) {
      const key = n.propertyName ?? (ts.isIdentifier(n.name) ? n.name : undefined);
      if (key !== undefined && (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && key.text === "backupReplication") {
        at(n, "BackupReplication delegate obtained by destructuring (R-2)");
      }
    }
    if (ts.isStringLiteralLike(n) && n.text === "backupReplication" && r !== "scripts/check-replication-invariants.ts" && !ts.isLiteralTypeNode(n.parent) &&
        !(ts.isElementAccessExpression(n.parent) && n.parent.argumentExpression === n)) {
      at(n, "BackupReplication delegate referenced by string outside a type (R-2)");
    }
    // 2i: fence imports.
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteralLike(n.moduleSpecifier) &&
        FENCE_MODULE_RE.test(n.moduleSpecifier.text) && r !== "lib/backup/replication/fence.ts") {
      if (ts.isExportDeclaration(n)) {
        at(n, "re-export from fence.ts is not allowed (R-2)");
      } else {
        const clause = n.importClause;
        if (clause?.name) at(n, "default import of fence.ts is not allowed (R-2)");
        const nb = clause?.namedBindings;
        if (nb && ts.isNamespaceImport(nb)) at(n, "namespace import of fence.ts is not allowed (R-2)");
        if (nb && ts.isNamedImports(nb)) {
          for (const el of nb.elements) {
            const imported = (el.propertyName ?? el.name).text;
            if (el.propertyName !== undefined && !el.isTypeOnly && !clause?.isTypeOnly) at(el, `aliased import of fence.${imported} is not allowed (R-2)`);
            const allow = FENCE_IMPORT_ALLOW[imported];
            if (allow !== undefined && !allow.includes(r)) at(el, `fence.${imported} may not be imported by ${r} (R-2)`);
          }
        }
      }
    }
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const arg = n.arguments[0];
      const literal = arg !== undefined && ts.isStringLiteralLike(arg);
      if ((literal && FENCE_MODULE_RE.test(arg.text)) || (!literal && mentionsTable)) {
        at(n, "dynamic import of fence.ts (or an unanalysable one in a file naming the table) is not allowed (R-2)");
      }
    }
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "require") {
      const arg = n.arguments[0];
      if (arg !== undefined && ts.isStringLiteralLike(arg) && FENCE_MODULE_RE.test(arg.text)) at(n, "require of fence.ts is not allowed (R-2)");
    }
    // 2a / 2b: delegate usage.
    if ((ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) && memberName(n) === "backupReplication") {
      const parent = n.parent;
      const method =
        (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === n
          ? memberName(parent)
          : null;
      const called = method !== null && ts.isCallExpression(parent.parent) && parent.parent.expression === parent;
      if (method === null || !called) {
        // Only a type position (e.g. `Pick<PrismaClient, "backupReplication">`)
        // is a string literal type, not an access — never reaches here.
        at(n, "BackupReplication delegate used other than as a direct method call (alias / computed access)");
      } else if (!READ_METHODS.has(method) && !allowedIn(allowedMut, method, n)) {
        at(parent.parent, `BackupReplication.${method} is not allowed in ${r}#${enclosingFunction(n) ?? "<top level>"} (R-2 write discipline)`);
      }
    }
    if (ts.isElementAccessExpression(n) && !ts.isStringLiteralLike(n.argumentExpression)) {
      // Computed delegate access on a Prisma client (e.g. tx[model]) in a
      // file that names the table → refuse; elsewhere it cannot target it
      // without the literal appearing somewhere (2f covers restore).
      if (
        mentionsTable &&
        /\b(prisma|tx|client)\b/.test(n.expression.getText(sf)) &&
        !/^\d/.test(n.argumentExpression.getText(sf)) &&
        !insideAllowedDelegateHelper(n)
      ) {
        at(n, "computed Prisma delegate access in a file that references BackupReplication");
      }
    }
    // 2c: raw SQL in string / template literals.
    if (ts.isStringLiteralLike(n) || ts.isTemplateExpression(n)) {
      const views = sqlViews(ts.isTemplateExpression(n)
        ? [n.head.text, ...n.templateSpans.map((s) => s.literal.text)].join(" ")
        : n.text);
      for (const text of views) {
        for (const m of text.matchAll(SQL_INDIRECT_RE)) {
          at(n, `raw SQL "${m[0].trim().split(/\s+/)[0]!.toUpperCase()} …" reaching "BackupReplication" indirectly is not allowed (R-2)`);
        }
      }
      // Each view is checked; the UPDATE count uses the view with the most matches.
      const perView = views.map((t) => [...t.matchAll(SQL_MUTATION_RE)]);
      const updatesHere = Math.max(...perView.map((ms) => ms.filter((m) => sqlKind(m[0]) === "UPDATE").length));
      let countedUpdates = 0;
      for (const m of perView.flat()) {
        const kind = sqlKind(m[0]);
        if (!allowedIn(allowedSql, kind, n)) {
          at(n, `raw SQL ${kind} on "BackupReplication" is not allowed in ${r}#${enclosingFunction(n) ?? "<top level>"} (R-2)`);
        } else if (kind === "UPDATE" && RAW_UPDATE_COUNT[r] !== undefined) {
          if (countedUpdates < updatesHere) { rawUpdates++; countedUpdates++; }
          const text = views[1];
          if (!/\bFOR\s+UPDATE\b/i.test(text) || !/\bSKIP\s+LOCKED\b/i.test(text)) {
            at(n, `raw UPDATE on "BackupReplication" in ${r} must lock its own rows (FOR UPDATE … SKIP LOCKED) (R-2 / CL-1)`);
          }
        }
      }
    }
    // 2g: nested relation writes through Backup.replications.
    if (ts.isPropertyAssignment(n) && propText(n.name) === "replications") {
      const init = n.initializer;
      if (ts.isObjectLiteralExpression(init)) {
        for (const p of init.properties) {
          const key =
            (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) || ts.isMethodDeclaration(p)) && p.name
              ? propText(p.name)
              : null;
          if (ts.isSpreadAssignment(p) || (key !== null && NESTED_WRITE_KEYS.has(key))) {
            at(p, "nested BackupReplication write through Backup.replications is not allowed (R-2)");
          }
        }
      } else if (init.kind !== ts.SyntaxKind.TrueKeyword && init.kind !== ts.SyntaxKind.FalseKeyword) {
        for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
          if (ts.isPropertyAssignment(p) && propText(p.name) === "data") {
            at(n, "non-literal `replications:` inside a `data:` object cannot be checked (R-2)");
            break;
          }
        }
      }
    }
    // 2d: unsafe raw.
    if (ts.isPropertyAccessExpression(n) && /^\$(execute|query)RawUnsafe$/.test(n.name.text)) {
      if (!isScript || mentionsTable) at(n, `${n.name.text} is not allowed here`);
    }
    // 2e: fence call shapes.
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "updateReplicationRowFenced") {
      const rule = FENCE_ARG_RULES[r];
      const arg = n.arguments[1]?.getText(sf).replace(/\s+/g, " ").trim() ?? "";
      if (rule === undefined || !rule(arg)) {
        at(n, `updateReplicationRowFenced expectation "${arg.slice(0, 60)}" is not an accepted shape for ${r}`);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  const expectedUpdates = RAW_UPDATE_COUNT[r];
  if (expectedUpdates !== undefined && rawUpdates !== expectedUpdates) {
    violations.push({ file: filePath, line: 0, snippet: `${rawUpdates} raw UPDATE statement(s)`, reason: `expected exactly ${expectedUpdates} reviewed raw UPDATE statements on "BackupReplication" in ${r} (R-2 / CL-1)` });
  }
  return violations;
}

// Top-level directories that hold no application source.
const SKIP_TOP_DIRS = new Set(["docs", "public", "backups"]);

export async function listSources(dir: string, out: string[] = []): Promise<string[]> {
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === "node_modules" || e.name.startsWith(".")) continue;
      if (rel(p) === "scripts/test-support") continue;
      if (dir === REPO_ROOT && SKIP_TOP_DIRS.has(e.name)) continue;
      await listSources(p, out);
    } else if (/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(e.name) && !/\.test\.[cm]?[jt]sx?$/.test(e.name) && !/\.d\.[cm]?ts$/.test(e.name)) {
      out.push(p);
    }
  }
  return out;
}

async function main(): Promise<void> {
  const violations: Violation[] = [];

  // PART 1 (recursive, AST).
  const replicationFiles = await listSources(REPLICATION_DIR);
  for (const f of replicationFiles) {
    violations.push(...scanBackupMutators(f, await fs.readFile(f, "utf8")));
  }

  // PART 2.
  const sources = await listSources(REPO_ROOT);
  for (const f of sources) {
    violations.push(...scanAst(f, await fs.readFile(f, "utf8")));
  }
  // 2f.
  const modelOrder = await fs.readFile(path.join(REPO_ROOT, "lib", "backup", "model-order.ts"), "utf8");
  const orderBlock = modelOrder.match(/export const MODEL_ORDER[\s\S]*?\];/)?.[0] ?? "";
  if (orderBlock.length === 0 || /"BackupReplication"/.test(orderBlock)) {
    violations.push({ file: path.join(REPO_ROOT, "lib", "backup", "model-order.ts"), line: 0, snippet: "MODEL_ORDER", reason: "BackupReplication must not be in MODEL_ORDER (restore delegate loop)" });
  }

  process.stdout.write("─── Replication invariant check (§M.2 + R-2) ───\n");
  process.stdout.write(`Part 1: scanned ${replicationFiles.length} file(s) under lib/backup/replication/** (AST) for Backup mutators.\n`);
  process.stdout.write(
    "  Forbidden: any non-read `backup` delegate method, raw SQL writing \"Backup\", nested Backup writes; `backup.create` only in restore-remote.ts (§N.3 step 5).\n"
  );
  process.stdout.write(`Part 2: scanned ${sources.length} production source file(s) (whole repository; see header for exclusions) on the TypeScript AST.\n`);
  process.stdout.write("  BackupReplication writes only via reviewed entry points; fenced writes use the accepted expectation shape.\n\n");

  if (violations.length === 0) {
    process.stdout.write("OK — no recognised invariant violation found (best-effort syntactic guard).\n");
    process.exit(0);
  }

  process.stdout.write(`FAIL — ${violations.length} violation(s):\n`);
  for (const v of violations) {
    process.stdout.write(`  ${rel(v.file)}:${v.line}: ${v.reason}\n`);
    process.stdout.write(`    ${v.snippet}\n`);
  }
  process.exit(1);
}

if (require.main === module) main().catch((err) => {
  // Defensive: any unexpected crash surfaces a diagnostic name (never
  // the raw message, which could echo a filesystem path we would
  // rather not print in a CI log).
  const name = err instanceof Error ? err.constructor.name : "unknown-error";
  process.stderr.write(`check-replication-invariants crashed: ${name}\n`);
  process.exit(2);
});
