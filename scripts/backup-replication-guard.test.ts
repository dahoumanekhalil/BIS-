// R-2 — the replication write-discipline guard itself (no DB).
//
// Run with:
//   npm run test:backup-replication-guard
//
// Feeds `scanAst` (scripts/check-replication-invariants.ts) synthetic
// sources that try to bypass it, and proves each one is reported; then
// proves the real tree is clean. Fixture file paths are only labels —
// nothing is written to disk.

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { REPO_ROOT, listSources, scanAst, scanBackupMutators } from "./check-replication-invariants";

const at = (p: string) => path.join(REPO_ROOT, ...p.split("/"));
const COUNT_RULE = /^expected exactly \d+ reviewed raw UPDATE/;
const all = (p: string, src: string) => scanAst(at(p), src).map((v) => v.reason);
// The per-file raw-UPDATE count rule fires on any worker.ts fixture; bypass
// tests must be caught by a rule of their own, so it is filtered here.
const reasons = (p: string, src: string) => all(p, src).filter((r) => !COUNT_RULE.test(r));

const LOCKED_UPDATE = "UPDATE \"BackupReplication\" SET status = 'PENDING' WHERE id IN (SELECT id FROM \"BackupReplication\" WHERE status = 'UPLOADING' FOR UPDATE SKIP LOCKED)";
const workerWith = (body: string) =>
  "async function claimNextReplicationRow(tx) { await tx.$queryRaw`WITH p AS (SELECT id FROM \"BackupReplication\" WHERE status = 'PENDING' FOR UPDATE SKIP LOCKED LIMIT 1) UPDATE \"BackupReplication\" t SET status = 'UPLOADING' FROM p WHERE t.id = p.id AND t.status = 'PENDING'`; }\n" +
  `export async function runReplicationWorkerTick(tx) { ${body} }`;

describe("guard catches BackupReplication write bypasses", () => {
  const BYPASSES: Array<[string, string, string]> = [
    ["direct update in a service", "lib/backup/replication/service.ts",
      `await prisma.backupReplication.update({ where: { id }, data: { status: "PENDING" } });`],
    ["receiver and method split across lines", "lib/backup/replication/verify-remote.ts",
      `await deps.prisma\n  .backupReplication\n  .updateMany({ where: { id }, data: {} });`],
    ["element-access method", "lib/backup/replication/reconcile.ts",
      `await deps.prisma.backupReplication["update"]({ where: { id }, data: {} });`],
    ["aliased delegate", "lib/backup/replication/reconcile.ts",
      `const d = deps.prisma.backupReplication; await d.update({ where: { id }, data: {} });`],
    ["string-indexed delegate", "app/admin/x.ts",
      `await (prisma as any)["backupReplication"].delete({ where: { id } });`],
    ["upsert anywhere", "lib/backup/replication/uploader.ts",
      `await deps.prisma.backupReplication.upsert({ where: { id }, create: {}, update: { status: "COMPLETED" } });`],
    ["mutation from an admin action", "app/admin/(protected)/backups/replication/actions.ts",
      `await prisma.backupReplication.updateMany({ where: {}, data: { status: "PENDING" } });`],
    ["mutation from a plain JS file", "server.js",
      `prisma.backupReplication.update({ where: { id }, data: { status: "PENDING" } });`],
    ["mutation from a component / root module", "components/admin/x.tsx",
      `export async function act() { await prisma.backupReplication.deleteMany({}); }`],
    ["raw lowercase update", "lib/backup/replication/service.ts",
      "await prisma.$executeRaw`update \"BackupReplication\" set status = 'PENDING'`;"],
    ["raw schema-qualified unquoted update", "lib/backup/replication/service.ts",
      "await prisma.$executeRaw`UPDATE public.BackupReplication SET status = 'PENDING'`;"],
    ["raw delete in the worker", "lib/backup/replication/worker.ts",
      workerWith("await tx.$executeRaw`DELETE FROM \"BackupReplication\" WHERE id = ${id}`;")],
    ["raw insert in restore", "lib/backup/restore.ts",
      "async function applyRestoreDestructively(tx) { await tx.$executeRaw`INSERT INTO \"BackupReplication\" (id) VALUES (${id})`; }"],
    ["unsafe raw in lib", "lib/backup/replication/service.ts",
      "await prisma.$executeRawUnsafe(sql);"],
    ["owner fence replaced by id-only expectation", "lib/backup/replication/uploader.ts",
      "await updateReplicationRowFenced(deps.prisma, { id: rep.id }, { status: \"COMPLETED\" });"],
    ["verify fence without the read state", "lib/backup/replication/verify-remote.ts",
      "await updateReplicationRowFenced(deps.prisma, { id: replicationId }, { lastVerifyLevel: \"FULL_SHA256\" });"],
    ["retry fence without attemptCount", "lib/backup/replication/service.ts",
      "await updateReplicationRowFenced(prisma, { id: rep.id, status: \"FAILED\" }, { status: \"PENDING\" });"],
    ["computed delegate in a file naming the table", "lib/backup/replication/service.ts",
      "const m = \"backupReplication\"; await (prisma as any)[m].update({}); // BackupReplication"],
    // Function pinning: an allowed method in its file, but outside its reviewed function.
    ["fence-file updateMany outside updateReplicationRowFenced", "lib/backup/replication/fence.ts",
      "export async function resetAll(p) { await p.backupReplication.updateMany({ where: {}, data: { status: \"PENDING\" } }); }"],
    ["restore deleteMany outside the carry-over", "lib/backup/restore.ts",
      "async function cleanup(tx) { await tx.backupReplication.deleteMany({}); }"],
    ["worker createMany at module top level", "lib/backup/replication/worker.ts",
      "await prisma.backupReplication.createMany({ data: [] });"],
    ["restore LOCK outside the destructive apply", "lib/backup/restore.ts",
      "async function other(tx) { await tx.$executeRaw`LOCK TABLE \"BackupReplication\" IN EXCLUSIVE MODE`; }"],
    // Worker raw UPDATEs must lock their own rows (no read-then-write).
    ["worker raw UPDATE without row locks", "lib/backup/replication/worker.ts",
      workerWith("await tx.$queryRaw`" + LOCKED_UPDATE + "`; await tx.$queryRaw`UPDATE \"BackupReplication\" SET status = 'PENDING' WHERE id IN (SELECT id FROM \"BackupReplication\" WHERE status = 'UPLOADING')`;")],
    // Nested relation writes (2g).
    ["nested create through Backup.replications", "app/admin/x.ts",
      "await prisma.backup.update({ where: { id }, data: { replications: { create: { destination: \"GOOGLE_DRIVE\" } } } });"],
    ["nested deleteMany through Backup.replications", "lib/backup/retention.ts",
      "await prisma.backup.update({ where: { id }, data: { replications: { deleteMany: {} } } });"],
    ["nested quoted-key update through Backup.replications", "lib/backup/x.ts",
      "await prisma.backup.update({ where: { id }, data: { \"replications\": { \"updateMany\": { where: {}, data: {} } } } });"],
    ["nested write hidden in a spread", "lib/backup/x.ts",
      "await prisma.backup.update({ where: { id }, data: { replications: { ...ops } } });"],
    ["nested write through a variable", "lib/backup/x.ts",
      "await prisma.backup.create({ data: { id, replications: ops } });"],
    // Indirect delegate access (2h).
    ["destructured delegate", "app/admin/x.ts",
      "const { backupReplication } = prisma; await backupReplication.update({ where: { id }, data: {} });"],
    ["destructured + renamed delegate", "lib/backup/x.ts",
      "const { backupReplication: br } = tx; await br.deleteMany({});"],
    ["Reflect.get delegate", "lib/backup/x.ts",
      "await (Reflect.get(prisma, \"backupReplication\") as any).update({ where: { id }, data: {} });"],
    // Fence primitive imports (2i).
    ["fence write primitive imported under an alias", "lib/backup/replication/reconcile.ts",
      "import { updateReplicationRowFenced as w } from \"./fence\"; await w(p, { id }, { status: \"PENDING\" });"],
    ["fence namespace import", "lib/backup/replication/reconcile.ts",
      "import * as f from \"./fence\"; await f.updateReplicationRowFenced(p, { id }, {});"],
    ["direct claim primitive imported outside the uploader", "lib/backup/replication/service.ts",
      "import { claimReplicationRow } from \"./fence\";"],
    ["re-key primitive imported by an admin action", "app/admin/x.ts",
      "import { rekeyFailedReplicationRowForRetry } from \"@/lib/backup/replication/fence\";"],
    ["fence re-export", "lib/backup/x.ts",
      "export { updateReplicationRowFenced } from \"./replication/fence\";"],
    ["dynamic fence import", "lib/backup/x.ts",
      "const f = await import(\"./replication/fence\");"],
    ["required fence", "server.js",
      "const f = require(\"./lib/backup/replication/fence\");"],
    // SQL forms (2j).
    ["comment-split raw update", "lib/backup/replication/service.ts",
      "await prisma.$executeRaw`UPDATE /**/ \"BackupReplication\" SET status = 'PENDING'`;"],
    ["line-comment-split raw delete", "lib/backup/x.ts",
      "await prisma.$executeRaw`DELETE -- x\nFROM \"BackupReplication\"`;"],
    ["TRUNCATE list naming the table", "lib/backup/x.ts",
      "await prisma.$executeRaw`TRUNCATE \"Backup\", \"BackupReplication\"`;"],
    ["TRUNCATE … CASCADE through the parent", "lib/backup/x.ts",
      "await prisma.$executeRaw`TRUNCATE \"Backup\" CASCADE`;"],
    ["DROP … CASCADE", "lib/backup/x.ts",
      "await prisma.$executeRaw`DROP TABLE \"Backup\" CASCADE`;"],
    ["MERGE INTO the table", "lib/backup/x.ts",
      "await prisma.$executeRaw`MERGE INTO \"BackupReplication\" t USING s ON t.id = s.id WHEN MATCHED THEN UPDATE SET status = 'PENDING'`;"],
    ["COPY into the table", "lib/backup/x.ts",
      "await prisma.$executeRaw`COPY \"BackupReplication\" FROM STDIN`;"],
    // Writes added / rewritten behind the reviewed code (2k).
    ["Prisma $extends query extension", "lib/db.ts",
      "export const p = prisma.$extends({ query: { backupReplication: { updateMany({ args, query }) { args.where = { id: args.where.id }; return query(args); } } } });"],
    ["Prisma $extends on $allModels", "lib/db.ts",
      "export const p = prisma.$extends({ query: { $allModels: { $allOperations({ args, query }) { return query(args); } } } });"],
    ["Prisma $use middleware", "lib/db.ts",
      "prisma.$use(async (params, next) => { if (params.model === \"X\") params.action = \"deleteMany\"; return next(params); });"],
    ["trigger created from application code", "lib/backup/x.ts",
      "await prisma.$executeRaw`CREATE TRIGGER t AFTER UPDATE ON \"Backup\" FOR EACH ROW EXECUTE FUNCTION f()`;"],
    ["rule created from application code", "lib/backup/x.ts",
      "await prisma.$executeRaw`CREATE OR REPLACE RULE r AS ON UPDATE TO \"Backup\" DO ALSO NOTHING`;"],
    ["function created from application code", "lib/backup/x.ts",
      "await prisma.$executeRaw`create or replace function f() returns trigger as $$ begin return null; end $$ language plpgsql`;"],
    ["Unicode-escaped identifier", "lib/backup/replication/service.ts",
      "await prisma.$executeRaw`UPDATE U&\"Backup!0052eplication\" UESCAPE '!' SET status = 'PENDING'`;"],
    ["ALTER TABLE IF EXISTS", "lib/backup/x.ts",
      "await prisma.$executeRaw`ALTER TABLE IF EXISTS \"BackupReplication\" DISABLE TRIGGER ALL`;"],
    ["DROP TABLE IF EXISTS", "lib/backup/x.ts",
      "await prisma.$executeRaw`DROP TABLE IF EXISTS \"BackupReplication\"`;"],
    ["updatable view over the table", "lib/backup/x.ts",
      "await tx.$executeRaw`CREATE TEMP VIEW v AS SELECT * FROM \"BackupReplication\"`; await tx.$executeRaw`UPDATE v SET status = 'PENDING'`;"],
    ["materialized view", "lib/backup/x.ts",
      "await tx.$executeRaw`CREATE MATERIALIZED VIEW mv AS SELECT 1`;"],
    ["dynamic SQL in a DO block", "lib/backup/x.ts",
      "await tx.$executeRaw`DO $$ BEGIN EXECUTE format('UPDATE %I SET status = ''PENDING''', 'BackupReplication'); END $$`;"],
    ["dynamic SQL in restore-target outside the reviewed function", "lib/backup/replication/restore-target.ts",
      "export async function other(c) { await c.$executeRaw`DO $$ BEGIN EXECUTE 'UPDATE x SET y = 1'; END $$`; }"],
    ["Prisma.raw of a fixed identifier", "lib/backup/x.ts",
      "await tx.$executeRaw`UPDATE ${Prisma.raw('\"BackupReplication\"')} SET status = 'PENDING'`;"],
    ["Prisma.raw of a computed value", "lib/backup/x.ts",
      "await tx.$executeRaw`UPDATE ${Prisma.raw(tableName)} SET status = 'PENDING'`;"],
    ["bare quoted identifier fragment", "lib/backup/x.ts",
      "const T = '\"BackupReplication\"';"],
    ["test-monitor exemption flag in production", "lib/backup/x.ts",
      "await tx.$queryRaw`SELECT set_config('r2.seed', 'on', true)`;"],
    // Review #4: quote-aware comment handling and the remaining literal forms.
    ["'--' inside a string before the write", "lib/backup/x.ts",
      "await tx.$executeRaw`WITH a AS (SELECT '--' AS c) UPDATE \"BackupReplication\" SET status = 'PENDING'`;"],
    ["'/*' … '*/' strings around the write", "lib/backup/x.ts",
      "await tx.$executeRaw`SELECT '/*'; UPDATE \"BackupReplication\" SET status = 'PENDING'; SELECT '*/'`;"],
    ["'--' string AND a comment-split write on one line (needs the quote-aware lexer)", "lib/backup/x.ts",
      "await tx.$executeRaw`SELECT '--'; UPDATE /**/ \"BackupReplication\" SET status = 'PENDING'`;"],
    ["'--' in a DO block before EXECUTE", "lib/backup/x.ts",
      "await tx.$executeRaw`DO $$ DECLARE c text := '--'; BEGIN EXECUTE format('UPDATE %I SET status = 1', 'x'); END $$`;"],
    ["EXECUTE of a variable named procedure", "lib/backup/x.ts",
      "await tx.$executeRaw`DO $$ DECLARE procedure text := 'x'; BEGIN EXECUTE procedure; END $$`;"],
    ["Prisma['raw']", "lib/backup/x.ts", "await tx.$executeRaw`UPDATE ${Prisma['raw'](t)} SET status = 1`;"],
    ["destructured raw from Prisma", "lib/backup/x.ts", "const { raw } = Prisma; await tx.$executeRaw`UPDATE ${raw(t)} SET a = 1`;"],
    ["aliased Prisma namespace", "lib/backup/x.ts", "import { Prisma as P } from \"@prisma/client\"; await tx.$executeRaw`UPDATE ${P.raw(t)} SET a = 1`;"],
    ["namespace-imported Prisma", "lib/backup/x.ts", "import * as C from \"@prisma/client\"; await tx.$executeRaw`UPDATE ${C.Prisma.raw(t)} SET a = 1`;"],
    ["raw imported from the runtime", "lib/backup/x.ts", "import { raw } from \"@prisma/client/runtime/library\";"],
    ["Prisma.Sql constructor", "lib/backup/x.ts", "await tx.$executeRaw(new Prisma.Sql([t], []));"],
    ["Prisma.sql fragment naming the table", "lib/backup/x.ts", "await tx.$executeRaw`UPDATE ${Prisma.sql`\"BackupReplication\" t`} SET status = 1`;"],
    ["DROP list without CASCADE", "lib/backup/x.ts", "await tx.$executeRaw`DROP TABLE IF EXISTS \"Foo\", \"BackupReplication\"`;"],
    ["ATTACH PARTITION", "lib/backup/x.ts", "await tx.$executeRaw`ALTER TABLE p ATTACH PARTITION \"BackupReplication\" DEFAULT`;"],
    ["INHERIT", "lib/backup/x.ts", "await tx.$executeRaw`ALTER TABLE child INHERIT parent`;"],
    ["LOCK without TABLE", "lib/backup/replication/service.ts", "await tx.$executeRaw`LOCK \"BackupReplication\" IN EXCLUSIVE MODE`;"],
    ["upper-case monitor flag", "lib/backup/x.ts", "await tx.$queryRaw`SELECT set_config('R2.SEED', 'on', true)`;"],
    ["import of a test file", "lib/backup/x.ts", "import { wipe } from \"./wipe.test\";"],
    ["require of test-support", "server.js", "const m = require(\"./scripts/test-support/fake-drive\");"],
    ["nested function re-using a reviewed name", "lib/backup/replication/fence.ts",
      "export async function other(p) { const updateReplicationRowFenced = async () => p.backupReplication.updateMany({ where: {}, data: {} }); await updateReplicationRowFenced(); }"],
    ["reviewed name declared as a class method", "lib/backup/restore.ts",
      "class X { async applyRestoreDestructively(tx) { await tx.backupReplication.deleteMany({}); } }"],
  ];
  for (const [name, file, src] of BYPASSES) {
    test(name, () => {
      assert.ok(reasons(file, src).length > 0, `guard missed: ${name}`);
    });
  }

  test("a fourth raw UPDATE in the worker (count pinned to 3)", () => {
    const src = workerWith(`await tx.$queryRaw\`${LOCKED_UPDATE}\`; await tx.$queryRaw\`${LOCKED_UPDATE}\`; await tx.$queryRaw\`${LOCKED_UPDATE}\`;`);
    assert.ok(all("lib/backup/replication/worker.ts", src).some((r) => COUNT_RULE.test(r)));
  });
});

describe("PART 1 (§M.2) — the replication tree never writes Backup", () => {
  const p1 = (p: string, src: string) => scanBackupMutators(at(p), src).map((v) => v.reason);
  const BYPASSES: Array<[string, string, string]> = [
    ["update split across lines", "lib/backup/replication/x.ts", "await deps.prisma\n  .backup\n  .update({ where: { id }, data: { status: \"FAILED\" } });"],
    ["element-access delete", "lib/backup/replication/x.ts", "await prisma.backup[\"delete\"]({ where: { id } });"],
    ["upsert in a nested directory", "lib/backup/replication/sub/x.ts", "await tx.backup.upsert({ where: { id }, create: {}, update: {} });"],
    ["create outside restore-remote", "lib/backup/replication/uploader.ts", "await deps.prisma.backup.create({ data: {} });"],
    ["aliased delegate", "lib/backup/replication/x.ts", "const b = deps.prisma.backup; await b.update({});"],
    ["destructured delegate", "lib/backup/replication/x.ts", "const { backup } = deps.prisma; await backup.update({});"],
    ["raw SQL update of Backup", "lib/backup/replication/x.ts", "await tx.$executeRaw`UPDATE \"Backup\" SET status = 'FAILED'`;"],
    ["comment-split raw delete of Backup", "lib/backup/replication/x.ts", "await tx.$executeRaw`DELETE /* x */ FROM \"Backup\"`;"],
    ["nested Backup write through the relation", "lib/backup/replication/x.ts", "await prisma.backupReplication.create({ data: { backup: { update: { status: \"FAILED\" } } } });"],
    ["DROP TABLE IF EXISTS Backup", "lib/backup/replication/x.ts", "await tx.$executeRaw`DROP TABLE IF EXISTS \"Backup\"`;"],
    ["'--' string hiding an UPDATE of Backup", "lib/backup/replication/x.ts", "await tx.$executeRaw`SELECT '--'; UPDATE \"Backup\" SET status = 'FAILED'`;"],
    ["DROP list naming Backup", "lib/backup/replication/x.ts", "await tx.$executeRaw`DROP TABLE \"Foo\", \"Backup\"`;"],
    ["mutator invoked via .call", "lib/backup/replication/x.ts", "await prisma.backup.update.call(prisma.backup, { where: { id }, data: {} });"],
    ["mutator invoked via Reflect.apply", "lib/backup/replication/x.ts", "await Reflect.apply(x.backup.update, x.backup, [{ where: { id }, data: {} }]);"],
    ["mutator taken from a differently-named receiver", "lib/backup/replication/x.ts", "const f = deps.store.backup.deleteMany; await f({});"],
  ];
  for (const [name, file, src] of BYPASSES) {
    test(name, () => assert.ok(p1(file, src).length > 0, `PART 1 missed: ${name}`));
  }
  test("reads, data objects named backup and the documented create are allowed", () => {
    assert.deepEqual(p1("lib/backup/replication/x.ts", "const b = await prisma.backup.findUnique({ where: { id } }); const n = ctx.backup.id; const { rep, backup } = await load(); await tx.$executeRaw`UPDATE \"BackupReplication\" SET x = 1`;"), []);
    assert.deepEqual(p1("lib/backup/replication/restore-remote.ts", "await prisma.backup.create({ data: {} });"), []);
  });
});

describe("guard accepts the reviewed entry points", () => {
  test("reads and relation filters are allowed everywhere", () => {
    assert.deepEqual(reasons("app/admin/x.ts", "await prisma.backupReplication.findMany({});"), []);
    assert.deepEqual(reasons("lib/backup/x.ts", "await tx.backup.findMany({ where: { replications: { none: { destination: D } } }, include: { replications: true } });"), []);
  });
  test("fence CAS, worker claim SQL and restore lock are allowed in their functions", () => {
    assert.deepEqual(reasons("lib/backup/replication/fence.ts", "export async function updateReplicationRowFenced(prisma, e, data) { await prisma.backupReplication.updateMany({ where, data }); }"), []);
    assert.deepEqual(all("lib/backup/replication/worker.ts", workerWith(`await tx.$queryRaw\`${LOCKED_UPDATE}\`; await tx.$queryRaw\`${LOCKED_UPDATE}\`;`)), []);
    assert.deepEqual(reasons("lib/backup/restore.ts", "async function applyRestoreDestructively(tx) { await tx.$transaction(async (t) => { await t.$executeRaw`LOCK TABLE \"BackupReplication\" IN EXCLUSIVE MODE`; await t.backupReplication.deleteMany({}); }); }"), []);
    assert.deepEqual(reasons("lib/backup/replication/uploader.ts", "await updateReplicationRowFenced(deps.prisma, owner, { lastAttemptAt: deps.now() });"), []);
    assert.deepEqual(reasons("lib/backup/replication/uploader.ts", "import { StaleReplicationRowError, claimReplicationRow, updateReplicationRowFenced, type ReplicationClaim } from \"./fence\";"), []);
    assert.deepEqual(reasons("app/admin/x.ts", "import { StaleReplicationRowError } from \"@/lib/backup/replication/fence\"; type P = Pick<PrismaClient, \"backupReplication\">;"), []);
    assert.deepEqual(reasons("scripts/x.ts", "const counts = { backupReplication: await prisma.backupReplication.count() };"), [], "a plain value under the key is not an extension");
    assert.deepEqual(reasons("lib/backup/replication/restore-target.ts", "export async function clearRemoteRestoreTargetMarker(client) { await client.$executeRaw`DO $$ BEGIN EXECUTE format('COMMENT ON DATABASE %I IS NULL', current_database()); END $$`; }"), [], "the one reviewed EXECUTE");
    assert.deepEqual(reasons("lib/backup/x.ts", "await audit({ entity: \"BackupReplication\" });"), [], "the model name as a plain (unquoted) label");
  });
});

describe("the real tree", () => {
  test("the scan covers every production source root (JS, components, root modules) and skips tests / test-support / deps", async () => {
    const files = new Set((await listSources(REPO_ROOT)).map((f) => path.relative(REPO_ROOT, f).split(path.sep).join("/")));
    for (const must of ["server.js", "middleware.ts", "lib/backup/replication/worker.ts", "lib/backup/restore.ts", "app/admin/(protected)/backups/replication/actions.ts", "scripts/check-replication-invariants.ts"]) {
      assert.ok(files.has(must), `scan misses ${must}`);
    }
    assert.ok([...files].some((f) => f.startsWith("components/")), "scan misses components/");
    for (const f of files) {
      assert.ok(!/(^|\/)node_modules\//.test(f) && !/\.test\.[cm]?[jt]sx?$/.test(f) && !f.startsWith("scripts/test-support/") && !f.startsWith("docs/"), `unexpected scan target ${f}`);
    }
  });
  test("check-replication-invariants exits 0", async () => {
    const { spawnSync } = await import("node:child_process");
    const r = spawnSync(process.execPath, ["--conditions=react-server", "--import", "tsx", "scripts/check-replication-invariants.ts"], { cwd: REPO_ROOT, encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  });
});
