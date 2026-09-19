import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import net from "node:net";

// No LAN interfaces, so the scan is limited to the explicit loopback check —
// nothing leaves this machine.
const mockInterfaces = vi.fn().mockReturnValue({});
vi.mock("node:os", () => ({
  default: { networkInterfaces: (...a) => mockInterfaces(...a) },
}));

const clientInstances = [];
const ClientCtor = vi.fn().mockImplementation(function (opts) {
  this.options = opts;
  this.connect = vi.fn().mockResolvedValue(undefined);
  this.query = vi.fn().mockResolvedValue({ rows: [] });
  this.end = vi.fn().mockResolvedValue(undefined);
  this.on = vi.fn();
  clientInstances.push(this);
});
vi.mock("pg", () => ({ default: { Client: ClientCtor } }));

const { scanForPostgres } = await import("../server/networkScan.js");

// Regression coverage for the one pg client in the codebase that had no
// 'error' guard. A pg Client is an EventEmitter with zero 'error' listeners
// of its own — verified directly: emitting 'error' on a fresh Client throws,
// which in a real socket callback is an uncaught exception that takes the
// whole process down rather than failing one probe. This client is the most
// exposed of all of them: it dials arbitrary LAN hosts that owe it nothing
// (firewalls, IDS appliances and printers all routinely accept a connection
// and then reset it), and the timeout race in verifyPostgres can abandon it
// while it's still live, leaving windows with no pending promise to absorb
// the error.
describe("network scan — the probe client is guarded against 'error'", () => {
  let server, port;

  beforeEach(async () => {
    clientInstances.length = 0;
    ClientCtor.mockClear();
    // A real listener, so the raw TCP probe finds the port open and the scan
    // actually proceeds to the Postgres-handshake verification step.
    server = net.createServer((socket) => socket.on("error", () => {}));
    await new Promise(r => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
  });

  afterEach(async () => {
    await new Promise(r => server.close(r));
  });

  it("attaches an 'error' listener to the probe client before connecting", async () => {
    await scanForPostgres([port]);

    expect(ClientCtor).toHaveBeenCalled();
    for (const client of clientInstances) {
      expect(client.on).toHaveBeenCalledWith("error", expect.any(Function));
    }
  }, 15000);

  it("the listener is attached at construction, before connect() is ever called", async () => {
    await scanForPostgres([port]);

    const client = clientInstances[0];
    const guardedAt = client.on.mock.invocationCallOrder[0];
    const connectedAt = client.connect.mock.invocationCallOrder[0];
    expect(guardedAt).toBeLessThan(connectedAt);
  }, 15000);
});
