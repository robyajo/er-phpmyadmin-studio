import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import mysql from "mysql2/promise";
import { Client as SshClient } from "ssh2";
import type {
  DatabaseConnectionInput,
  SshConnectionInput,
} from "./schemas";

export interface ManagedConnection {
  close: (discard?: boolean) => Promise<void>;
  conn: mysql.Connection;
}

export interface ConnectionOptions {
  bypassPool?: boolean;
  discardAfterUse?: boolean;
  multipleStatements?: boolean;
  timeoutMs?: number;
}

const SSH_IDLE_TTL_MS = 120_000;
const MYSQL_IDLE_TTL_MS = 60_000;
const MYSQL_PING_SKIP_WINDOW_MS = 3_000;
const MYSQL_PING_TIMEOUT_MS = 2_000;
const MAX_IDLE_PER_KEY = 4;

interface CachedKeyEntry {
  content: Buffer;
  mtimeMs: number;
}

interface PooledSshTunnel {
  activeForwardCount: number;
  client: SshClient;
  idleTimer: ReturnType<typeof setTimeout> | null;
  key: string;
}

interface PooledMysqlEntry {
  conn: mysql.Connection;
  idleTimer: ReturnType<typeof setTimeout> | null;
  lastUsedAt: number;
  poolKey: string;
  sshTunnelKey?: string;
}

const privateKeyCache = new Map<string, CachedKeyEntry>();
const sshTunnelPool = new Map<string, PooledSshTunnel>();
const pendingSshConnects = new Map<string, Promise<PooledSshTunnel>>();
const mysqlIdlePool = new Map<string, PooledMysqlEntry[]>();

function hashObject(value: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function getSshPoolKey(ssh: SshConnectionInput): string {
  return hashObject({
    authType: ssh.auth_type || "password",
    host: ssh.host,
    key: ssh.key || "",
    passphrase: ssh.passphrase || "",
    password: ssh.password || "",
    port: ssh.port || 22,
    username: ssh.username || "root",
  });
}

function getMysqlPoolKey(
  input: DatabaseConnectionInput,
  options?: ConnectionOptions
): string {
  return hashObject({
    database: input.database || "",
    host: input.host || "127.0.0.1",
    method: input.method || "direct",
    multipleStatements: Boolean(options?.multipleStatements),
    password: input.password || "",
    port: input.port || 3306,
    ssh: input.method === "ssh" && input.ssh ? getSshPoolKey(input.ssh) : null,
    user: input.user || "root",
  });
}

function isFatalConnectionError(err: unknown): boolean {
  const code = String((err as any)?.code || "");
  const msg = String((err as any)?.message || err || "").toLowerCase();
  if (
    code === "PROTOCOL_CONNECTION_LOST" ||
    code === "ECONNRESET" ||
    code === "EPIPE" ||
    code === "ETIMEDOUT" ||
    code === "ENOTCONN" ||
    code === "ECONNREFUSED" ||
    code === "ER_SERVER_SHUTDOWN"
  ) {
    return true;
  }
  return (
    msg.includes("connection lost") ||
    msg.includes("closed state") ||
    msg.includes("socket closed") ||
    msg.includes("not connected") ||
    msg.includes("broken pipe")
  );
}

async function destroyMysqlConnection(conn: mysql.Connection): Promise<void> {
  try {
    await conn.end();
  } catch {
    try {
      conn.destroy();
    } catch {
      // ignore
    }
  }
}

function scheduleSshIdleCleanup(tunnel: PooledSshTunnel): void {
  if (tunnel.idleTimer) {
    clearTimeout(tunnel.idleTimer);
    tunnel.idleTimer = null;
  }
  if (tunnel.activeForwardCount > 0) return;

  tunnel.idleTimer = setTimeout(() => {
    if (sshTunnelPool.get(tunnel.key) === tunnel && tunnel.activeForwardCount <= 0) {
      evictSshTunnel(tunnel.key, tunnel);
    }
  }, SSH_IDLE_TTL_MS);
  tunnel.idleTimer.unref();
}

function evictSshTunnel(key: string, expected?: PooledSshTunnel): void {
  const current = sshTunnelPool.get(key);
  if (!current || (expected && current !== expected)) return;
  if (current.idleTimer) {
    clearTimeout(current.idleTimer);
    current.idleTimer = null;
  }
  sshTunnelPool.delete(key);
  try {
    current.client.end();
  } catch {
    // ignore
  }
}

function touchSshTunnel(key?: string): void {
  if (!key) return;
  const tunnel = sshTunnelPool.get(key);
  if (tunnel) {
    scheduleSshIdleCleanup(tunnel);
  }
}

/**
 * Resolves private key content from a file path or direct string (cached by mtime).
 */
async function resolvePrivateKey(
  keyInput?: string | null
): Promise<Buffer | string | undefined> {
  if (!keyInput || !keyInput.trim()) {
    return undefined;
  }

  const trimmed = keyInput.trim();
  if (trimmed.includes("-----BEGIN")) {
    return trimmed;
  }

  let resolvedPath = trimmed;
  if (resolvedPath.startsWith("~")) {
    resolvedPath = path.join(os.homedir(), resolvedPath.slice(1));
  }

  try {
    const stat = await fs.stat(resolvedPath);
    const cached = privateKeyCache.get(resolvedPath);
    if (cached && cached.mtimeMs === stat.mtimeMs) {
      return cached.content;
    }
    const content = await fs.readFile(resolvedPath);
    privateKeyCache.set(resolvedPath, { content, mtimeMs: stat.mtimeMs });
    return content;
  } catch (err: any) {
    throw new Error(
      `Gagal membaca berkas SSH Private Key di "${resolvedPath}": ${err?.message || String(err)}`
    );
  }
}

/**
 * Tests an SSH connection and retrieves host key and fingerprint information.
 */
export function inspectSshConnection(
  ssh: SshConnectionInput,
  timeoutMs = 8000
): Promise<{ fingerprint: string; keyAlgorithm: string }> {
  return new Promise((resolve, reject) => {
    const client = new SshClient();
    let fingerprint = "";
    let keyAlgorithm = "ssh-ed25519";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        client.end();
      } catch {
        // ignore
      }
      reject(
        new Error(
          `Timeout (${timeoutMs}ms) saat menghubungi server SSH ${ssh.host}:${ssh.port || 22}`
        )
      );
    }, timeoutMs);

    client
      .on("handshake", (negotiated: any) => {
        if (negotiated?.serverHostKey) {
          keyAlgorithm = String(negotiated.serverHostKey);
        }
      })
      .on("ready", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          client.end();
        } catch {
          // ignore
        }
        resolve({
          fingerprint: fingerprint || "SHA256:Verified",
          keyAlgorithm,
        });
      })
      .on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });

    (async () => {
      try {
        const privateKey = await resolvePrivateKey(ssh.key);
        client.connect({
          host: ssh.host,
          hostVerifier: (hashedKey: string | Buffer) => {
            fingerprint =
              typeof hashedKey === "string"
                ? hashedKey
                : Buffer.isBuffer(hashedKey)
                  ? `SHA256:${hashedKey.toString("base64")}`
                  : String(hashedKey);
            return true;
          },
          keepaliveCountMax: 3,
          keepaliveInterval: 15000,
          passphrase: ssh.passphrase || ssh.password || undefined,
          password: ssh.password || undefined,
          port: ssh.port || 22,
          privateKey,
          readyTimeout: timeoutMs,
          username: ssh.username || "root",
        });
      } catch (err) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    })();
  });
}

async function connectSshTunnel(
  ssh: SshConnectionInput,
  tunnelKey: string,
  timeoutMs: number
): Promise<PooledSshTunnel> {
  const sshClient = new SshClient();
  const privateKey = await resolvePrivateKey(ssh.key);

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        sshClient.end();
      } catch {
        // ignore
      }
      reject(
        new Error(
          `Koneksi SSH Timeout (${timeoutMs}ms) ke ${ssh.host}:${ssh.port || 22}`
        )
      );
    }, timeoutMs);

    sshClient
      .on("ready", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      })
      .on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(
          new Error(
            `Gagal autentikasi/koneksi SSH ke ${ssh.host}: ${err?.message || String(err)}`
          )
        );
      })
      .connect({
        host: ssh.host,
        keepaliveCountMax: 3,
        keepaliveInterval: 15000,
        passphrase: ssh.passphrase || ssh.password || undefined,
        password: ssh.password || undefined,
        port: ssh.port || 22,
        privateKey,
        readyTimeout: timeoutMs,
        username: ssh.username || "root",
      });
  });

  const entry: PooledSshTunnel = {
    activeForwardCount: 0,
    client: sshClient,
    idleTimer: null,
    key: tunnelKey,
  };

  sshClient.on("close", () => evictSshTunnel(tunnelKey, entry));
  sshClient.on("end", () => evictSshTunnel(tunnelKey, entry));
  sshClient.on("error", () => evictSshTunnel(tunnelKey, entry));

  sshTunnelPool.set(tunnelKey, entry);
  scheduleSshIdleCleanup(entry);
  return entry;
}

async function acquireSshTunnel(
  ssh: SshConnectionInput,
  timeoutMs: number
): Promise<PooledSshTunnel> {
  const tunnelKey = getSshPoolKey(ssh);
  const existing = sshTunnelPool.get(tunnelKey);
  if (existing) {
    if (existing.idleTimer) {
      clearTimeout(existing.idleTimer);
      existing.idleTimer = null;
    }
    return existing;
  }

  let pending = pendingSshConnects.get(tunnelKey);
  if (!pending) {
    pending = connectSshTunnel(ssh, tunnelKey, timeoutMs).finally(() => {
      pendingSshConnects.delete(tunnelKey);
    });
    pendingSshConnects.set(tunnelKey, pending);
  }
  return pending;
}

function forwardThroughTunnel(
  tunnel: PooledSshTunnel,
  targetHost: string,
  targetPort: number
): Promise<any> {
  return new Promise((resolve, reject) => {
    tunnel.client.forwardOut(
      "127.0.0.1",
      0,
      targetHost,
      targetPort,
      (err, forwardStream) => {
        if (err) {
          return reject(
            new Error(
              `SSH Tunnel forwardOut gagal ke ${targetHost}:${targetPort}: ${err?.message || String(err)}`
            )
          );
        }
        resolve(forwardStream);
      }
    );
  });
}

/**
 * Connects to MySQL/MariaDB over a pooled SSH tunnel.
 */
async function createSshTunneledRawConnection(
  input: DatabaseConnectionInput,
  options?: ConnectionOptions
): Promise<{ conn: mysql.Connection; sshTunnelKey?: string }> {
  const ssh = input.ssh!;
  const timeoutMs = options?.timeoutMs || 10000;
  const targetHost = input.host || "127.0.0.1";
  const targetPort = input.port || 3306;

  let tunnel = await acquireSshTunnel(ssh, timeoutMs);
  let stream: any;

  try {
    stream = await forwardThroughTunnel(tunnel, targetHost, targetPort);
  } catch {
    // Tunnel may have closed remotely while idle; evict and retry once with a fresh tunnel.
    evictSshTunnel(tunnel.key, tunnel);
    tunnel = await acquireSshTunnel(ssh, timeoutMs);
    stream = await forwardThroughTunnel(tunnel, targetHost, targetPort);
  }

  tunnel.activeForwardCount += 1;
  if (tunnel.idleTimer) {
    clearTimeout(tunnel.idleTimer);
    tunnel.idleTimer = null;
  }

  let releasedForward = false;
  const releaseForward = () => {
    if (releasedForward) return;
    releasedForward = true;
    tunnel.activeForwardCount = Math.max(0, tunnel.activeForwardCount - 1);
    scheduleSshIdleCleanup(tunnel);
  };

  stream.once("close", releaseForward);
  stream.once("error", releaseForward);

  try {
    const conn = await mysql.createConnection({
      connectTimeout: timeoutMs,
      database: input.database || undefined,
      multipleStatements: options?.multipleStatements,
      password: input.password,
      stream,
      user: input.user,
    });
    return { conn, sshTunnelKey: tunnel.key };
  } catch (err) {
    releaseForward();
    try {
      stream.destroy();
    } catch {
      // ignore
    }
    throw err;
  }
}

async function createRawMysqlConnection(
  input: DatabaseConnectionInput,
  options?: ConnectionOptions
): Promise<{ conn: mysql.Connection; sshTunnelKey?: string }> {
  if (input.method === "ssh" && input.ssh && input.ssh.host) {
    return await createSshTunneledRawConnection(input, options);
  }

  const timeoutMs = options?.timeoutMs || 8000;
  const conn = await mysql.createConnection({
    connectTimeout: timeoutMs,
    database: input.database || undefined,
    host: input.host,
    multipleStatements: options?.multipleStatements,
    password: input.password,
    port: input.port,
    user: input.user,
  });

  return { conn };
}

function isConnStreamHealthy(conn: mysql.Connection): boolean {
  const rawConn = conn as unknown as {
    connection?: { stream?: { destroyed?: boolean; writableEnded?: boolean } };
  };
  const stream = rawConn.connection?.stream;
  if (!stream) return true;
  return !stream.destroyed && !stream.writableEnded;
}

async function acquirePooledEntry(
  poolKey: string
): Promise<PooledMysqlEntry | null> {
  const bucket = mysqlIdlePool.get(poolKey);
  if (!bucket || bucket.length === 0) return null;

  while (bucket.length > 0) {
    const entry = bucket.pop()!;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (bucket.length === 0) {
      mysqlIdlePool.delete(poolKey);
    }

    if (!isConnStreamHealthy(entry.conn)) {
      await destroyMysqlConnection(entry.conn);
      continue;
    }

    if (Date.now() - entry.lastUsedAt < MYSQL_PING_SKIP_WINDOW_MS) {
      return entry;
    }

    try {
      let pingTimer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        entry.conn.ping().finally(() => {
          if (pingTimer) clearTimeout(pingTimer);
        }),
        new Promise<never>((_, reject) => {
          pingTimer = setTimeout(
            () => reject(new Error("MySQL ping timeout")),
            MYSQL_PING_TIMEOUT_MS
          );
        }),
      ]);
      return entry;
    } catch {
      await destroyMysqlConnection(entry.conn);
    }
  }

  return null;
}

function releasePooledEntry(entry: PooledMysqlEntry): void {
  if (!isConnStreamHealthy(entry.conn)) {
    void destroyMysqlConnection(entry.conn);
    return;
  }

  let bucket = mysqlIdlePool.get(entry.poolKey);
  if (!bucket) {
    bucket = [];
    mysqlIdlePool.set(entry.poolKey, bucket);
  }

  if (bucket.length >= MAX_IDLE_PER_KEY) {
    void destroyMysqlConnection(entry.conn);
    return;
  }

  entry.lastUsedAt = Date.now();
  entry.idleTimer = setTimeout(() => {
    const currentBucket = mysqlIdlePool.get(entry.poolKey);
    if (!currentBucket) return;
    const idx = currentBucket.indexOf(entry);
    if (idx !== -1) {
      currentBucket.splice(idx, 1);
      if (currentBucket.length === 0) {
        mysqlIdlePool.delete(entry.poolKey);
      }
      void destroyMysqlConnection(entry.conn);
    }
  }, MYSQL_IDLE_TTL_MS);
  entry.idleTimer.unref();

  bucket.push(entry);
  touchSshTunnel(entry.sshTunnelKey);
}

/**
 * Acquires a managed database connection (pooled by default for fast reuse).
 */
export async function createDatabaseConnection(
  input: DatabaseConnectionInput,
  options?: ConnectionOptions
): Promise<ManagedConnection> {
  if (options?.bypassPool) {
    const { conn } = await createRawMysqlConnection(input, options);
    let closed = false;
    return {
      close: async () => {
        if (closed) return;
        closed = true;
        await destroyMysqlConnection(conn);
      },
      conn,
    };
  }

  const poolKey = getMysqlPoolKey(input, options);
  const pooled = await acquirePooledEntry(poolKey);
  const { conn, sshTunnelKey } = pooled
    ? { conn: pooled.conn, sshTunnelKey: pooled.sshTunnelKey }
    : await createRawMysqlConnection(input, options);

  let released = false;
  return {
    close: async (discard = false) => {
      if (released) return;
      released = true;
      if (discard || options?.discardAfterUse) {
        await destroyMysqlConnection(conn);
        return;
      }
      releasePooledEntry({
        conn,
        idleTimer: null,
        lastUsedAt: Date.now(),
        poolKey,
        sshTunnelKey,
      });
    },
    conn,
  };
}

/**
 * Executes an operation with a pooled connection and guaranteed cleanup/eviction on error.
 */
export async function withDatabaseConnection<T>(
  input: DatabaseConnectionInput,
  options: ConnectionOptions | undefined,
  fn: (conn: mysql.Connection) => Promise<T>
): Promise<T> {
  const { conn, close } = await createDatabaseConnection(input, options);
  let discard = Boolean(options?.discardAfterUse);
  try {
    return await fn(conn);
  } catch (err) {
    if (isFatalConnectionError(err)) {
      discard = true;
    }
    throw err;
  } finally {
    await close(discard);
  }
}

/**
 * Closes all idle MySQL connections and pooled SSH tunnels (e.g. on app quit).
 */
export async function closeAllDatabaseConnections(): Promise<void> {
  const closingPromises: Promise<void>[] = [];

  for (const [, bucket] of mysqlIdlePool.entries()) {
    for (const entry of bucket) {
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = null;
      }
      closingPromises.push(destroyMysqlConnection(entry.conn));
    }
  }
  mysqlIdlePool.clear();

  for (const [key, tunnel] of sshTunnelPool.entries()) {
    evictSshTunnel(key, tunnel);
  }
  privateKeyCache.clear();

  await Promise.allSettled(closingPromises);
}

/**
 * Exposes pool metrics for diagnostics and unit testing.
 */
export function getDatabasePoolStats(): {
  cachedKeys: number;
  idleMysqlConnections: number;
  openSshTunnels: number;
} {
  let idleMysqlConnections = 0;
  for (const bucket of mysqlIdlePool.values()) {
    idleMysqlConnections += bucket.length;
  }
  return {
    cachedKeys: privateKeyCache.size,
    idleMysqlConnections,
    openSshTunnels: sshTunnelPool.size,
  };
}
