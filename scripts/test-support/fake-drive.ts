// File-backed fake Google Drive for integration tests.
//
// TEST SUPPORT ONLY — never imported by application code. It stands in
// for the two Drive surfaces the replication code talks to:
//   * the narrow `DriveFolderApi` (`files.get` / `files.list`), and
//   * the raw `HttpClient` protocol: resumable upload (init POST, chunk
//     PUT, status query) and media download (`?alt=media`, honouring the
//     streaming `sink` exactly like `defaultHttpClient`).
//
// State lives in a directory (`state.json` + `blobs/`) so a SOURCE
// process (real uploader) and a RESTORE process (real service) can share
// one "Drive". Every request requires the configured bearer token, and
// call counters + fault switches let tests prove "no Drive I/O happened"
// and exercise failure paths. Nothing here is evidence of real Drive
// behaviour.

import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, existsSync, appendFileSync } from "node:fs";
import path from "node:path";

import type { DriveFileMeta, DriveFolderApi } from "../../lib/backup/replication/folder";
import type { HttpClient, HttpRequest, HttpResponse } from "../../lib/backup/replication/http";

export const FAKE_FOLDER_MIME = "application/vnd.google-apps.folder";
const UPLOAD_URL_PREFIX = "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable";
const SESSION_URL_PREFIX = "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=";
const MEDIA_URL_RE = /^https:\/\/www\.googleapis\.com\/drive\/v3\/files\/([A-Za-z0-9_-]+)\?alt=media(&|$)/;

export type FakeFile = {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  appProperties: Record<string, string>;
  trashed: boolean;
  size: number;
  md5Checksum: string;
};

type Session = {
  meta: { name: string; mimeType: string; parents: string[]; appProperties: Record<string, string> };
  total: number;
  received: number;
};

type State = {
  files: FakeFile[];
  sessions: Record<string, Session>;
  faults: { list?: number; get?: number; media?: number };
};

export type FakeDriveCounters = { list: number; get: number; media: number; upload: number };

function googleError(status: number): Error {
  const err = new Error(`fake drive ${status}`) as Error & {
    status: number;
    code: number;
    response: { status: number; data: Record<string, unknown> };
  };
  err.status = status;
  err.code = status;
  err.response = { status, data: {} };
  return err;
}

function resp(status: number, headers: Record<string, string> = {}, body: Buffer | string = ""): HttpResponse {
  return { status, headers, body: typeof body === "string" ? Buffer.from(body, "utf-8") : body };
}

export class FakeDriveStore {
  readonly counters: FakeDriveCounters = { list: 0, get: 0, media: 0, upload: 0 };
  /** Artificial latency on `files.list` (this instance only) for overlap tests. */
  listLatencyMs = 0;

  constructor(
    readonly dir: string,
    private readonly bearer: string
  ) {
    mkdirSync(path.join(dir, "blobs"), { recursive: true });
    if (!existsSync(this.statePath)) this.save({ files: [], sessions: {}, faults: {} });
  }

  private get statePath(): string {
    return path.join(this.dir, "state.json");
  }
  private blobPath(id: string): string {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("bad fake id");
    return path.join(this.dir, "blobs", id);
  }
  load(): State {
    return JSON.parse(readFileSync(this.statePath, "utf-8")) as State;
  }
  save(s: State): void {
    const tmp = this.statePath + ".tmp";
    writeFileSync(tmp, JSON.stringify(s));
    renameSync(tmp, this.statePath);
  }
  resetCounters(): void {
    this.counters.list = this.counters.get = this.counters.media = this.counters.upload = 0;
  }

  // ── Fixture helpers (direct state manipulation) ──────────────────────
  newId(): string {
    return "fk" + randomBytes(12).toString("hex");
  }
  addFolder(name: string, marker: string | null): string {
    const s = this.load();
    const id = this.newId();
    s.files.push({
      id, name, mimeType: FAKE_FOLDER_MIME, parents: [], trashed: false, size: 0, md5Checksum: "",
      appProperties: marker === null ? {} : { marker }
    });
    this.save(s);
    return id;
  }
  /** Copy an existing file (metadata + bytes) under a new id. */
  duplicate(fileId: string): string {
    const s = this.load();
    const src = s.files.find((f) => f.id === fileId);
    if (!src) throw new Error("no such fake file");
    const id = this.newId();
    s.files.push({ ...src, id, appProperties: { ...src.appProperties }, parents: [...src.parents] });
    this.save(s);
    writeFileSync(this.blobPath(id), readFileSync(this.blobPath(fileId)));
    return id;
  }
  update(fileId: string, patch: Partial<Omit<FakeFile, "id">>): FakeFile {
    const s = this.load();
    const f = s.files.find((x) => x.id === fileId);
    if (!f) throw new Error("no such fake file");
    const before = { ...f, appProperties: { ...f.appProperties }, parents: [...f.parents] };
    Object.assign(f, patch);
    this.save(s);
    return before;
  }
  remove(fileId: string): void {
    const s = this.load();
    s.files = s.files.filter((f) => f.id !== fileId);
    this.save(s);
    rmSync(this.blobPath(fileId), { force: true });
  }
  readBlob(fileId: string): Buffer {
    return readFileSync(this.blobPath(fileId));
  }
  writeBlob(fileId: string, bytes: Buffer): void {
    writeFileSync(this.blobPath(fileId), bytes);
  }
  setFault(kind: "list" | "get" | "media", status: number | null): void {
    const s = this.load();
    if (status === null) delete s.faults[kind];
    else s.faults[kind] = status;
    this.save(s);
  }

  // ── DriveFolderApi ───────────────────────────────────────────────────
  driveApi(): DriveFolderApi {
    return {
      files: {
        get: async (params) => {
          this.counters.get++;
          const s = this.load();
          if (s.faults.get) throw googleError(s.faults.get);
          const f = s.files.find((x) => x.id === params.fileId);
          if (!f) throw googleError(404);
          return { data: toMeta(f) };
        },
        list: async (params) => {
          this.counters.list++;
          if (this.listLatencyMs > 0) await new Promise((r) => setTimeout(r, this.listLatencyMs));
          const s = this.load();
          if (s.faults.list) throw googleError(s.faults.list);
          const filters = parseQuery(params.q);
          const hits = s.files.filter((f) => matches(f, filters)).slice(0, params.pageSize);
          return { data: { files: hits.map(toMeta) } };
        }
      }
    };
  }

  // ── HttpClient (resumable upload + media download) ───────────────────
  http(): HttpClient {
    return async (req: HttpRequest) => {
      const auth = req.headers.Authorization ?? req.headers.authorization;
      const isSessionPut = req.method === "PUT" && req.url.startsWith(SESSION_URL_PREFIX);
      // Session URIs are bearer-equivalent; Drive does not require the
      // header on chunk PUTs. Every other request must carry the token.
      if (!isSessionPut && auth !== `Bearer ${this.bearer}`) return resp(401);

      if (req.method === "POST" && req.url.startsWith(UPLOAD_URL_PREFIX)) {
        this.counters.upload++;
        const meta = JSON.parse(String(req.body)) as Session["meta"];
        const total = Number(req.headers["X-Upload-Content-Length"]);
        const s = this.load();
        const uploadId = randomBytes(16).toString("hex");
        s.sessions[uploadId] = { meta, total, received: 0 };
        this.save(s);
        writeFileSync(this.blobPath("session-" + uploadId), Buffer.alloc(0));
        return resp(200, { location: SESSION_URL_PREFIX + uploadId });
      }

      if (isSessionPut) {
        this.counters.upload++;
        const uploadId = req.url.slice(SESSION_URL_PREFIX.length);
        const s = this.load();
        const sess = s.sessions[uploadId];
        if (!sess) return resp(404);
        const range = req.headers["Content-Range"] ?? "";
        const status = /^bytes \*\/(\d+)$/.exec(range);
        if (!status) {
          const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
          if (!m || Number(m[1]) !== sess.received) return resp(400);
          const chunk = Buffer.isBuffer(req.body) ? req.body : Buffer.from(String(req.body ?? ""));
          appendFileSync(this.blobPath("session-" + uploadId), chunk);
          sess.received += chunk.byteLength;
          this.save(s);
        }
        if (sess.received < sess.total) {
          return resp(308, sess.received > 0 ? { range: `bytes=0-${sess.received - 1}` } : {});
        }
        // Complete: materialize the file.
        const id = this.newId();
        renameSync(this.blobPath("session-" + uploadId), this.blobPath(id));
        const bytes = readFileSync(this.blobPath(id));
        const file: FakeFile = {
          id, name: sess.meta.name, mimeType: sess.meta.mimeType, parents: sess.meta.parents,
          appProperties: sess.meta.appProperties, trashed: false, size: bytes.byteLength,
          md5Checksum: createHash("md5").update(bytes).digest("hex")
        };
        const s2 = this.load();
        delete s2.sessions[uploadId];
        s2.files.push(file);
        this.save(s2);
        return resp(200, { "content-type": "application/json" }, JSON.stringify({
          id, name: file.name, mimeType: file.mimeType, size: String(file.size), md5Checksum: file.md5Checksum
        }));
      }

      const media = req.method === "GET" ? MEDIA_URL_RE.exec(req.url) : null;
      if (media) {
        this.counters.media++;
        const s = this.load();
        if (s.faults.media) return resp(s.faults.media);
        const f = s.files.find((x) => x.id === media[1]);
        if (!f || f.trashed) return resp(404);
        const bytes = readFileSync(this.blobPath(f.id));
        if (!req.sink) {
          return resp(200, { "content-length": String(bytes.byteLength) }, bytes);
        }
        // Streaming path, mirroring `defaultHttpClient`.
        if (BigInt(bytes.byteLength) > req.sink.maxBytes) {
          return { ...resp(200, { "content-length": String(bytes.byteLength) }), streamedBytes: 0n, sizeLimitExceeded: true };
        }
        let sent = 0n;
        for (let i = 0; i < bytes.byteLength; i += 64 * 1024) {
          const chunk = bytes.subarray(i, i + 64 * 1024);
          await req.sink.write(chunk);
          sent += BigInt(chunk.byteLength);
        }
        return { ...resp(200, { "content-length": String(bytes.byteLength) }), streamedBytes: sent };
      }

      return resp(400);
    };
  }
}

// ── Query evaluation (the subset of Drive `q=` the app emits) ──────────

type Filters = {
  props: Array<[string, string]>;
  mimeType: string | null;
  parent: string | null;
  notTrashed: boolean;
};

function parseQuery(q: string): Filters {
  const props: Array<[string, string]> = [];
  for (const m of q.matchAll(/appProperties has \{ key='([^']+)' and value='([^']+)' \}/g)) {
    props.push([m[1]!, m[2]!]);
  }
  return {
    props,
    mimeType: /mimeType='([^']+)'/.exec(q)?.[1] ?? null,
    parent: /'([^']+)' in parents/.exec(q)?.[1] ?? null,
    notTrashed: q.includes("trashed=false")
  };
}

function matches(f: FakeFile, q: Filters): boolean {
  if (q.notTrashed && f.trashed) return false;
  if (q.mimeType !== null && f.mimeType !== q.mimeType) return false;
  if (q.parent !== null && !f.parents.includes(q.parent)) return false;
  return q.props.every(([k, v]) => f.appProperties[k] === v);
}

function toMeta(f: FakeFile): DriveFileMeta & { size: string; md5Checksum: string; parents: string[] } {
  return {
    id: f.id, name: f.name, mimeType: f.mimeType, trashed: f.trashed,
    appProperties: { ...f.appProperties }, parents: [...f.parents],
    size: String(f.size), md5Checksum: f.md5Checksum
  };
}
