import type { EventEmitter as NodeEventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { createConnectionMock, sshClientsCreated } = vi.hoisted(() => ({
  createConnectionMock: vi.fn(),
  sshClientsCreated: [] as Array<{
    connectCalls: number;
    endCalls: number;
    forwardOutCalls: number;
  }>,
}));

vi.mock("electron", () => ({
  dialog: {
    showOpenDialog: vi.fn(),
    showSaveDialog: vi.fn(),
  },
}));

vi.mock("mysql2/promise", () => ({
  default: {
    createConnection: (...args: any[]) => createConnectionMock(...args),
  },
}));

vi.mock("ssh2", async () => {
  const { EventEmitter } = await import("node:events");
  class MockSshClient extends EventEmitter {
    stats = { connectCalls: 0, endCalls: 0, forwardOutCalls: 0 };

    constructor() {
      super();
      sshClientsCreated.push(this.stats);
    }

    connect(_cfg: any) {
      this.stats.connectCalls += 1;
      queueMicrotask(() => this.emit("ready"));
      return this;
    }

    forwardOut(
      _srcIp: string,
      _srcPort: number,
      _dstIp: string,
      _dstPort: number,
      cb: (err: Error | null, stream?: NodeEventEmitter) => void
    ) {
      this.stats.forwardOutCalls += 1;
      const stream = new EventEmitter() as NodeEventEmitter & {
        destroyed?: boolean;
        destroy?: () => void;
        writableEnded?: boolean;
      };
      stream.destroyed = false;
      stream.writableEnded = false;
      stream.destroy = () => {
        stream.destroyed = true;
      };
      cb(null, stream);
    }

    end() {
      this.stats.endCalls += 1;
      this.emit("end");
      this.emit("close");
    }
  }

  return { Client: MockSshClient };
});

import {
  closeAllDatabaseConnections,
  createDatabaseConnection,
  getDatabasePoolStats,
  withDatabaseConnection,
} from "@/ipc/database/connection-helper";
import { call } from "@orpc/server";
import { getDatabases } from "@/ipc/database/handlers";

function makeMockConn() {
  return {
    connection: {
      stream: { destroyed: false, writableEnded: false },
    },
    destroy: vi.fn(),
    end: vi.fn(async () => {}),
    ping: vi.fn(async () => {}),
    query: vi.fn(async (): Promise<[any[], any[]]> => [[{ ok: 1 }], []]),
  };
}

describe("Database & SSH Connection Pooling", () => {
  beforeEach(() => {
    createConnectionMock.mockReset();
    sshClientsCreated.length = 0;
  });

  afterEach(async () => {
    await closeAllDatabaseConnections();
  });

  it("reuses idle MySQL connections across sequential queries", async () => {
    createConnectionMock.mockImplementation(async () => makeMockConn());

    const baseInput = {
      database: "app_db",
      host: "127.0.0.1",
      method: "direct" as const,
      password: "secret",
      port: 3306,
      ssh: null,
      user: "root",
    };

    await withDatabaseConnection(baseInput, undefined, async (conn) => {
      await conn.query("SELECT 1");
    });

    await withDatabaseConnection(baseInput, undefined, async (conn) => {
      await conn.query("SELECT 2");
    });

    expect(createConnectionMock).toHaveBeenCalledTimes(1);
    expect(getDatabasePoolStats().idleMysqlConnections).toBe(1);
  });

  it("reuses a single SSH tunnel for concurrent and sequential SSH-tunneled queries", async () => {
    createConnectionMock.mockImplementation(async () => makeMockConn());

    const sshInput = {
      database: "prod_db",
      host: "127.0.0.1",
      method: "ssh" as const,
      password: "db_pw",
      port: 3306,
      ssh: {
        auth_type: "password" as const,
        host: "bastion.example.com",
        password: "ssh_pw",
        port: 22,
        username: "ubuntu",
      },
      user: "db_user",
    };

    await Promise.all([
      withDatabaseConnection(sshInput, undefined, (c) => c.query("SELECT 1")),
      withDatabaseConnection(sshInput, undefined, (c) => c.query("SELECT 2")),
    ]);

    expect(sshClientsCreated).toHaveLength(1);
    expect(sshClientsCreated[0].connectCalls).toBe(1);
    expect(sshClientsCreated[0].forwardOutCalls).toBe(2);
    expect(getDatabasePoolStats().openSshTunnels).toBe(1);
  });

  it("evicts broken connections on fatal socket/protocol errors", async () => {
    const conn1 = makeMockConn();
    conn1.query.mockRejectedValueOnce(
      Object.assign(new Error("Connection lost"), {
        code: "PROTOCOL_CONNECTION_LOST",
      })
    );
    const conn2 = makeMockConn();

    createConnectionMock
      .mockResolvedValueOnce(conn1)
      .mockResolvedValueOnce(conn2);

    const input = {
      database: "app_db",
      host: "127.0.0.1",
      method: "direct" as const,
      password: "secret",
      port: 3306,
      ssh: null,
      user: "root",
    };

    await expect(
      withDatabaseConnection(input, undefined, (c) => c.query("SELECT 1"))
    ).rejects.toThrow("Connection lost");

    expect(conn1.end).toHaveBeenCalledTimes(1);
    expect(getDatabasePoolStats().idleMysqlConnections).toBe(0);

    await withDatabaseConnection(input, undefined, (c) => c.query("SELECT 1"));
    expect(createConnectionMock).toHaveBeenCalledTimes(2);
  });

  it("bypasses the pool when bypassPool is true and cleans up everything on closeAll", async () => {
    createConnectionMock.mockImplementation(async () => makeMockConn());

    const input = {
      database: "app_db",
      host: "127.0.0.1",
      method: "direct" as const,
      password: "secret",
      port: 3306,
      ssh: null,
      user: "root",
    };

    const fresh = await createDatabaseConnection(input, { bypassPool: true });
    await fresh.close();
    expect(getDatabasePoolStats().idleMysqlConnections).toBe(0);

    await withDatabaseConnection(input, undefined, (c) => c.query("SELECT 1"));
    expect(getDatabasePoolStats().idleMysqlConnections).toBe(1);

    await closeAllDatabaseConnections();
    expect(getDatabasePoolStats().idleMysqlConnections).toBe(0);
    expect(getDatabasePoolStats().openSshTunnels).toBe(0);
  });

  it("connects without pre-selecting a potentially missing default database when listing databases (getDatabases)", async () => {
    createConnectionMock.mockImplementation(async (cfg: any) => {
      if (cfg.database === "dev_store") {
        throw new Error("Unknown database 'dev_store'");
      }
      const conn = makeMockConn();
      conn.query.mockResolvedValueOnce([
        [{ Database: "information_schema" }, { Database: "my_local_app" }],
        [],
      ]);
      return conn;
    });

    const res = await call(getDatabases, {
      database: "dev_store",
      host: "127.0.0.1",
      method: "direct",
      password: "",
      port: 3306,
      ssh: null,
      user: "root",
    });

    expect(res.ok).toBe(true);
    expect(res.databases).toEqual(["information_schema", "my_local_app"]);
  });
});
