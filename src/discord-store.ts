import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createHash } from "node:crypto";
import { ensure } from "./domain.ts";

export type Inbox = {
  channel_id: string | null;
  id: string;
  content: string;
  reply_id: string | null;
  source_message_id: string | null;
  request_key: string | null;
  attempts: number;
  created_at: number;
  reply_attempt_at: number | null;
};
export type Watch = {
  channel_id: string | null;
  id: string;
  run_id: string;
  reply_id: string | null;
  attempt_at: number | null;
  attempts: number;
  notified: number;
  progress_id: string | null;
  last_state: string | null;
  report_revision?: string | null;
  report_checked_at?: number | null;
};
export class DiscordStore {
  readonly db: DatabaseSync;
  private lock: DatabaseSync | undefined;
  constructor(path: string, identity: string) {
    if (path !== ":memory:")
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    if (path !== ":memory:") {
      this.lock = new DatabaseSync(path + ".lock");
      this.lock.exec(
        "CREATE TABLE IF NOT EXISTS singleton(id INTEGER); BEGIN EXCLUSIVE;",
      );
      chmodSync(path + ".lock", 0o600);
    }
    this.db = new DatabaseSync(path);
    if (path !== ":memory:") chmodSync(path, 0o600);
    this.db
      .exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
  CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS inbox(id TEXT PRIMARY KEY,content TEXT NOT NULL,created_at INTEGER NOT NULL,reply_id TEXT,reply_attempt_at INTEGER,attempts INTEGER NOT NULL DEFAULT 0,next_at INTEGER NOT NULL DEFAULT 0,done INTEGER NOT NULL DEFAULT 0,response TEXT);
  CREATE TABLE IF NOT EXISTS watches(id TEXT PRIMARY KEY,run_id TEXT NOT NULL UNIQUE,reply_id TEXT,attempt_at INTEGER,attempts INTEGER NOT NULL DEFAULT 0,notified INTEGER NOT NULL DEFAULT 0,last_state TEXT);
  `);
    const columns = this.db.prepare("PRAGMA table_info(inbox)").all() as {
      name: string;
    }[];
    for (const column of ["source_message_id", "request_key", "channel_id"])
      if (!columns.some((c) => c.name === column))
        this.db.exec(`ALTER TABLE inbox ADD COLUMN ${column} TEXT`);
    this.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS inbox_request_key ON inbox(request_key) WHERE request_key IS NOT NULL",
    );
    if (
      !(
        this.db.prepare("PRAGMA table_info(watches)").all() as {
          name: string;
        }[]
      ).some((c) => c.name === "channel_id")
    )
      this.db.exec("ALTER TABLE watches ADD COLUMN channel_id TEXT");
    const watchColumns = this.db
      .prepare("PRAGMA table_info(watches)")
      .all() as { name: string }[];
    for (const [column, type] of [
      ["report_revision", "TEXT"],
      ["report_checked_at", "INTEGER"],
    ])
      if (!watchColumns.some((item) => item.name === column))
        this.db.exec(`ALTER TABLE watches ADD COLUMN ${column} ${type}`);
    const fingerprint = createHash("sha256").update(identity).digest("hex");
    ensure(
      !this.setting("identity") || this.setting("identity") === fingerprint,
      "Discord state belongs to another account or channel. Use a separate state directory.",
    );
    this.set("identity", fingerprint);
  }
  setting(key: string) {
    return (
      this.db.prepare("SELECT value FROM settings WHERE key=?").get(key) as
        | { value: string }
        | undefined
    )?.value;
  }
  set(key: string, value: string) {
    this.db
      .prepare(
        "INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(key, value);
  }
  command(id: string) {
    return (
      this.db
        .prepare("SELECT content FROM inbox WHERE id=? AND done=1")
        .get(id) as { content: string } | undefined
    )?.content;
  }
  add(
    id: string,
    content: string,
    now = Date.now(),
    source?: string,
    requestKey?: string,
    channelId?: string,
  ) {
    if (
      this.db
        .prepare(
          "SELECT 1 FROM inbox WHERE id=? OR (request_key IS NOT NULL AND request_key=?)",
        )
        .get(id, requestKey ?? null)
    )
      return false;
    ensure(
      (
        this.db
          .prepare("SELECT count(*) AS n FROM inbox WHERE done=0")
          .get() as { n: number }
      ).n < 100,
      "Discord command queue is full.",
    );
    this.db
      .prepare(
        "INSERT INTO inbox(id,content,created_at,source_message_id,request_key,channel_id) VALUES(?,?,?,?,?,?)",
      )
      .run(
        id,
        content,
        now,
        source ?? null,
        requestKey ?? null,
        channelId ?? null,
      );
    return true;
  }
  next(now = Date.now()) {
    return this.db
      .prepare(
        "SELECT * FROM inbox WHERE done=0 AND next_at<=? ORDER BY created_at,id LIMIT 1",
      )
      .get(now) as Inbox | undefined;
  }
  replyAttempt(id: string) {
    this.db
      .prepare(
        "UPDATE inbox SET reply_attempt_at=COALESCE(reply_attempt_at,?) WHERE id=?",
      )
      .run(Date.now(), id);
  }
  reply(id: string, reply: string) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare("UPDATE inbox SET response=NULL WHERE reply_id=? AND id<>?")
        .run(reply, id);
      this.db.prepare("UPDATE inbox SET reply_id=? WHERE id=?").run(reply, id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  begin(id: string) {
    this.db.prepare("UPDATE inbox SET attempts=attempts+1 WHERE id=?").run(id);
  }
  retry(id: string) {
    this.db
      .prepare("UPDATE inbox SET next_at=? WHERE id=?")
      .run(Date.now() + 30000, id);
  }
  finish(id: string, response: string, runId?: string, channelId?: string) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare("UPDATE inbox SET response=?,done=1 WHERE id=?")
        .run(response, id);
      if (runId)
        this.db
          .prepare(
            "INSERT INTO watches(id,run_id,channel_id) VALUES(?,?,?) ON CONFLICT(run_id) DO NOTHING",
          )
          .run(id, runId, channelId ?? null);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  // Current  | Event           | Condition        | Next     | Effect
  // pending  | start confirmed | saved run ID     | consumed | clear preview, watch run
  // consumed | repeated start  | same run ID      | consumed | preserve existing watch
  // consumed | delivery retry  | no response left | consumed | no approval reappears
  watchRun(id: string, runId: string) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("UPDATE inbox SET response=NULL WHERE id=?").run(id);
      this.db
        .prepare(
          "INSERT INTO watches(id,run_id) VALUES(?,?) ON CONFLICT(run_id) DO NOTHING",
        )
        .run(id, runId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  pendingResponses(id?: string) {
    return this.db
      .prepare(
        "SELECT id,reply_id,response,reply_attempt_at,source_message_id,channel_id FROM inbox WHERE done=1 AND response IS NOT NULL AND (? IS NULL OR id=?) LIMIT 20",
      )
      .all(id ?? null, id ?? null) as {
      id: string;
      channel_id: string | null;
      reply_id: string | null;
      response: string;
      reply_attempt_at: number;
      source_message_id: string | null;
    }[];
  }
  delivered(id: string) {
    this.db.prepare("UPDATE inbox SET response=NULL WHERE id=?").run(id);
  }
  watches() {
    return this.db
      .prepare(
        "SELECT watches.*, inbox.reply_id AS progress_id FROM watches LEFT JOIN inbox ON inbox.id=watches.id WHERE notified=0 ORDER BY watches.id LIMIT 20",
      )
      .all() as Watch[];
  }
  refreshProgress(replyId: string) {
    this.db
      .prepare(
        "UPDATE watches SET last_state=NULL,report_revision=NULL,report_checked_at=NULL WHERE id IN (SELECT id FROM inbox WHERE reply_id=?)",
      )
      .run(replyId);
  }
  progress(id: string, state: string) {
    this.db
      .prepare("UPDATE watches SET last_state=? WHERE id=?")
      .run(state, id);
  }
  reportChecked(id: string, revision: string, at: number) {
    this.db
      .prepare(
        "UPDATE watches SET report_revision=?,report_checked_at=? WHERE id=? AND notified=0",
      )
      .run(revision, at, id);
  }
  watchAttempt(id: string) {
    this.db
      .prepare(
        "UPDATE watches SET attempt_at=COALESCE(attempt_at,?),attempts=attempts+1 WHERE id=?",
      )
      .run(Date.now(), id);
  }
  notified(id: string, replyId: string) {
    this.db
      .prepare("UPDATE watches SET notified=1,reply_id=? WHERE id=?")
      .run(replyId, id);
  }
  prune() {
    this.db
      .prepare(
        "DELETE FROM inbox WHERE done=1 AND response IS NULL AND request_key IS NULL AND created_at<? AND id NOT IN (SELECT id FROM watches WHERE notified=0)",
      )
      .run(Date.now() - 30 * 86400000);
  }
  close() {
    this.db.close();
    this.lock?.close();
  }
}
