import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import * as sqliteVec from "sqlite-vec";
import { INDEXES_SQL, SCHEMA_SQL, migrationsSql, vecSchemaSql } from "./schema";
import { seedDatabase, seedModels } from "./seed";
import { EMBEDDING_DIM, getEmbeddingConfig } from "../embeddings";

// 单例连接：Next.js 开发模式热更新下复用，避免重复打开数据库。
const globalForDb = globalThis as unknown as { __tcs_db?: DatabaseSync; __tcs_vec?: boolean };

/** app_settings 中记录「当前向量由哪个通道 / 模型 / 维度生成」的键。 */
const EMBEDDING_SIGNATURE_KEY = "embedding_signature";

/** 向量来源签名：任一段变化都意味着旧向量与新查询不可比（本地哈希 vs 远端模型、换模型、改维度）。 */
function embeddingSignature(): string {
  const cfg = getEmbeddingConfig();
  return [cfg.configured ? "remote" : "local", cfg.model, String(EMBEDDING_DIM)].join("\u0000");
}

function describeSignature(signature: string): string {
  const [channel, model, dim] = signature.split("\u0000");
  return `${channel}${model ? `:${model}` : ""}/${dim}d`;
}

/**
 * 向量来源守卫：签名与库中记录不一致时清空向量表与分块内嵌向量，由 ensureVectors 按新配置重建。
 * 维度变化已由上面重建 vec0 表的分支处理；这里补上「维度相同但模型 / 通道变了」的情况——
 * 旧实现只补缺失向量，切换模型后历史用例等无归属分块会一直保留旧向量，与新向量混在同一张表里。
 * 首次运行（无签名记录）只写入不清空。签名持久化在 app_settings，用裸 SQL 避免与 queries 循环依赖。
 */
function guardEmbeddingSignature(db: DatabaseSync, vecEnabled: boolean): void {
  try {
    const signature = embeddingSignature();
    const row = db.prepare("SELECT value FROM app_settings WHERE key = ?").get(EMBEDDING_SIGNATURE_KEY) as
      | { value?: string | null }
      | undefined;
    const previous = row?.value?.trim();
    if (previous && previous !== signature && vecEnabled) {
      db.exec("DELETE FROM knowledge_vectors");
      db.exec("UPDATE knowledge_chunks SET embedding = NULL");
      console.warn(
        `[sqlite-vec] Embedding 配置由 ${describeSignature(previous)} 变更为 ${describeSignature(signature)}，已清空旧向量；首次检索时按新配置重建。`,
      );
    }
    db.prepare(
      "INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    ).run(EMBEDDING_SIGNATURE_KEY, signature, nowIso());
  } catch (err) {
    // 守卫失败不阻断启动：最坏情况是沿用旧向量（与改动前行为一致）
    console.warn("[sqlite-vec] 向量来源签名检查失败:", (err as Error).message);
  }
}

/**
 * 清理孤儿向量：分块已删除但向量行仍留在 vec0 表里（历史遗留，现有删除路径都会同步清向量）。
 * 孤儿不会被错召回（rankWithin 按分块过滤），但会占用 KNN 的 k 个名额——存量库中约一半向量是孤儿时，
 * 单条查询的向量候选被挤掉一到四成。每次启动执行一次；无孤儿时只是一次空扫描。
 */
function pruneOrphanVectors(db: DatabaseSync): void {
  try {
    const result = db.prepare("DELETE FROM knowledge_vectors WHERE chunk_id NOT IN (SELECT id FROM knowledge_chunks)").run();
    const removed = Number(result.changes);
    if (removed > 0) {
      console.warn(`[sqlite-vec] 已清理 ${removed} 条孤儿向量（分块已删除、不再参与检索的向量行）。`);
    }
  } catch (err) {
    // 清理失败不影响启动：孤儿只是浪费名额，不会造成错误结果
    console.warn("[sqlite-vec] 孤儿向量清理失败:", (err as Error).message);
  }
}

function resolveDbPath(): string {
  const configured = process.env.APP_DB_PATH ?? "./data/test-case-studio.db";
  return resolve(process.cwd(), configured);
}

/** 已存在向量表声明的维度（vec0 建表语句里固定写死 FLOAT[n]）；表不存在时返回 null。 */
function existingVecDim(db: DatabaseSync): number | null {
  try {
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'knowledge_vectors'").get() as
      | { sql?: string }
      | undefined;
    const m = row?.sql?.match(/FLOAT\s*\[\s*(\d+)\s*\]/i);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

function openDatabase(): DatabaseSync {
  const path = resolveDbPath();
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

  // allowExtension：允许加载 sqlite-vec 原生扩展（PRD §3.1 向量检索）。
  const db = new DatabaseSync(path, { allowExtension: true });
  db.exec(SCHEMA_SQL);
  // 旧库补列迁移
  const hasColumn = (table: string, column: string) =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === column);
  for (const stmt of migrationsSql(hasColumn)) db.exec(stmt);
  db.exec(INDEXES_SQL);

  let vecEnabled = false;
  try {
    sqliteVec.load(db);
    // vec0 虚拟表的维度写死在建表语句里（FLOAT[n]），CREATE IF NOT EXISTS 不会因 EMBEDDING_DIM
    // 变化而重建。维度改了却沿用旧表，写入时会被 vec 层拒绝或静默错位——这里显式检测并重建：
    // drop 旧表 + 清空 knowledge_chunks.embedding，随后由用户重新同步知识库灌入新向量。
    const previousDim = existingVecDim(db);
    if (previousDim !== null && previousDim !== EMBEDDING_DIM) {
      db.exec("DROP TABLE knowledge_vectors");
      db.exec("UPDATE knowledge_chunks SET embedding = NULL");
      console.warn(
        `[sqlite-vec] 向量维度由 ${previousDim} 变更为 ${EMBEDDING_DIM}，已重建向量表并清空旧向量；请重新同步知识库以重建索引。`,
      );
    }
    db.exec(vecSchemaSql(EMBEDDING_DIM));
    vecEnabled = true;
  } catch (err) {
    // 扩展不可用时降级为纯 FTS5/本地向量，保证主链路不中断。
    console.warn("[sqlite-vec] 扩展加载失败，降级为本地向量检索:", (err as Error).message);
  }
  globalForDb.__tcs_vec = vecEnabled;

  guardEmbeddingSignature(db, vecEnabled);
  if (vecEnabled) pruneOrphanVectors(db);
  seedModels(db);
  seedDatabase(db);
  return db;
}

// dev HMR 下连接会跨模块重载复用；新增表/列/索引需要在已存在的连接上补跑一次 DDL。
// 生产环境模块只加载一次，schemaRefreshed 在 openDatabase 后即为 true。
let schemaRefreshed = false;

export function getDb(): DatabaseSync {
  if (!globalForDb.__tcs_db) {
    globalForDb.__tcs_db = openDatabase();
    schemaRefreshed = true;
  } else if (!schemaRefreshed) {
    const db = globalForDb.__tcs_db;
    db.exec(SCHEMA_SQL);
    const hasColumn = (table: string, column: string) =>
      (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === column);
    for (const stmt of migrationsSql(hasColumn)) db.exec(stmt);
    db.exec(INDEXES_SQL);
    schemaRefreshed = true;
  }
  return globalForDb.__tcs_db;
}

/** sqlite-vec 是否可用。 */
export function isVecEnabled(): boolean {
  getDb();
  return Boolean(globalForDb.__tcs_vec);
}

export type Row = Record<string, unknown>;

// node:sqlite 返回的行对象为 null prototype，无法跨 Server/Client 边界序列化，
// 因此统一转换为普通对象后返回。
function plain<T>(row: T): T {
  return { ...(row as object) } as T;
}

export function all<T = Row>(sql: string, params: unknown[] = []): T[] {
  const rows = getDb().prepare(sql).all(...(params as never[])) as T[];
  return rows.map(plain);
}

export function get<T = Row>(sql: string, params: unknown[] = []): T | undefined {
  const row = getDb().prepare(sql).get(...(params as never[])) as T | undefined;
  return row ? plain(row) : undefined;
}

export function run(sql: string, params: unknown[] = []): void {
  getDb().prepare(sql).run(...(params as never[]));
}

/** 事务深度（嵌套时只有最外层负责 BEGIN/COMMIT）。 */
const txDepth = { n: 0 };

/**
 * 多语句写库的事务包裹：中途抛错整体回滚，避免部分写入（如 updateProject 先删成员后重写，
 * 中途失败会把成员清空）。同步执行——SQLite 同步 API 下事务体内不得有 await。
 */
export function inTransaction<T>(fn: () => T): T {
  if (txDepth.n > 0) return fn();
  const db = getDb();
  db.exec("BEGIN");
  txDepth.n += 1;
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  } finally {
    txDepth.n -= 1;
  }
}

export function newId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}${rand}`;
}

// 本地时区的时间戳字符串（秒级），用于列表展示与排序。
export function nowIso(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
