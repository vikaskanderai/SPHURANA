import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../server/connectionStore.js", () => ({ getConnection: vi.fn() }));

const mockSetLogStream = vi.fn();
vi.mock("../../server/logStreamStore.js", () => ({
  getLogStream: vi.fn(),
  setLogStream: (...a) => mockSetLogStream(...a),
  clearLogStream: vi.fn(),
}));

const { readNewEntries } = await import("../../server/routes/logStream.js");

const PREFIX = (pid) => `2024-01-01 10:00:00.100 UTC [${pid}] postgres@sphurana_test`;

function makeClient(queryImpl) {
  return { query: queryImpl };
}

describe("readNewEntries", () => {
  beforeEach(() => mockSetLogStream.mockClear());

  it("returns [] without reading the file when size <= offset (no new data)", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{ filename: "postgresql.log", size: "500" }] });
    const client = makeClient(query);
    const stream = { client, filename: "postgresql.log", offset: 500, leftover: "" };

    const entries = await readNewEntries("sess", stream);

    expect(entries).toEqual([]);
    // Only the size-check query ran — no pg_read_binary_file call.
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("correctly detects new data when size crosses a digit boundary past a smaller-looking offset (the documented bigint-as-string trap)", async () => {
    // offset=99110 (numeric), size arrives from pg as the STRING "100294".
    // A naive string comparison ("100294" <= "99110") is true (lexicographic),
    // which would wrongly conclude "no new data". currentFileAndSize's Number()
    // cast must prevent that regression.
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [{ filename: "postgresql.log", size: "100294" }] })
      .mockResolvedValueOnce({ rows: [{ data: Buffer.from("") }] });
    const client = makeClient(query);
    const stream = { client, filename: "postgresql.log", offset: 99110, leftover: "" };

    await readNewEntries("sess", stream);

    // The second call is the actual pg_read_binary_file read — proving the
    // code decided there WAS new data (size > offset), not the buggy inverse.
    expect(query).toHaveBeenCalledTimes(2);
    const readCall = query.mock.calls[1];
    expect(readCall[1]).toEqual(["postgresql.log", 99110, 100294 - 99110]);
  });

  it("resets the offset to 0 and switches filenames when the log file has rotated", async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [{ filename: "postgresql-2.log", size: "50" }] })
      .mockResolvedValueOnce({ rows: [{ data: Buffer.from(`${PREFIX(1)} LOG:  duration: 1.000 ms  statement: SELECT 1\n`) }] });
    const client = makeClient(query);
    const stream = { client, filename: "postgresql-1.log", offset: 900, leftover: "", backendPid: 999 };

    await readNewEntries("sess", stream);

    const readCall = query.mock.calls[1];
    expect(readCall[1]).toEqual(["postgresql-2.log", 0, 50]); // offset reset to 0 on the new file
    expect(mockSetLogStream).toHaveBeenCalledWith("sess", expect.objectContaining({ filename: "postgresql-2.log", offset: 50 }));
  });

  it("filters out entries whose pid matches the stream's own dedicated backend pid (echo prevention, layer 2)", async () => {
    const logText = `${PREFIX(555)} LOG:  duration: 1.000 ms  statement: SELECT pg_current_logfile()\n` +
                     `${PREFIX(42)} LOG:  duration: 2.000 ms  statement: SELECT * FROM users\n`;
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [{ filename: "postgresql.log", size: "1000" }] })
      .mockResolvedValueOnce({ rows: [{ data: Buffer.from(logText) }] });
    const client = makeClient(query);
    const stream = { client, filename: "postgresql.log", offset: 0, leftover: "", backendPid: 555 };

    const entries = await readNewEntries("sess", stream);

    expect(entries).toHaveLength(1);
    expect(entries[0].pid).toBe(42);
  });

  it("filters out entries tagged with the internal-query comment even from a different pid (echo prevention, layer 1)", async () => {
    const logText = `${PREFIX(77)} LOG:  duration: 0.500 ms  statement: /* sphurana:internal */ SELECT 1\n` +
                     `${PREFIX(78)} LOG:  duration: 1.500 ms  statement: SELECT 2\n`;
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [{ filename: "postgresql.log", size: "1000" }] })
      .mockResolvedValueOnce({ rows: [{ data: Buffer.from(logText) }] });
    const client = makeClient(query);
    const stream = { client, filename: "postgresql.log", offset: 0, leftover: "", backendPid: 555 };

    const entries = await readNewEntries("sess", stream);

    expect(entries).toHaveLength(1);
    expect(entries[0].sql).toBe("SELECT 2");
  });

  it("does NOT filter out pg_terminate_backend calls even though they run through the same pool (they are deliberately untagged, per design)", async () => {
    const logText = `${PREFIX(80)} LOG:  duration: 0.200 ms  statement: SELECT pg_terminate_backend($1)\n`;
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [{ filename: "postgresql.log", size: "1000" }] })
      .mockResolvedValueOnce({ rows: [{ data: Buffer.from(logText) }] });
    const client = makeClient(query);
    const stream = { client, filename: "postgresql.log", offset: 0, leftover: "", backendPid: 555 };

    const entries = await readNewEntries("sess", stream);
    expect(entries).toHaveLength(1);
  });

  it("discards a runaway leftover buffer instead of keeping it forever (memory guard)", async () => {
    const hugePartialLine = "x".repeat(1_000_001); // exceeds MAX_BUFFERED_LEFTOVER (1,000,000)
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [{ filename: "postgresql.log", size: "2000000" }] })
      .mockResolvedValueOnce({ rows: [{ data: Buffer.from(hugePartialLine) }] }); // no trailing newline -> becomes leftover
    const client = makeClient(query);
    const stream = { client, filename: "postgresql.log", offset: 0, leftover: "" };

    await readNewEntries("sess", stream);

    expect(mockSetLogStream).toHaveBeenCalledWith("sess", expect.objectContaining({ leftover: "" }));
  });

  it("keeps a leftover buffer under the size guard intact for the next poll", async () => {
    const partial = `2024-01-01 10:00:00.100 UTC [90] postgres@db LOG:  duration: 1.0 ms  statement: SELECT 'incomple`;
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [{ filename: "postgresql.log", size: "200" }] })
      .mockResolvedValueOnce({ rows: [{ data: Buffer.from(partial) }] });
    const client = makeClient(query);
    const stream = { client, filename: "postgresql.log", offset: 0, leftover: "" };

    await readNewEntries("sess", stream);

    expect(mockSetLogStream).toHaveBeenCalledWith("sess", expect.objectContaining({ leftover: partial }));
  });

  it("handles a null pg_read_binary_file result (e.g. nothing readable) as empty text without throwing", async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [{ filename: "postgresql.log", size: "10" }] })
      .mockResolvedValueOnce({ rows: [{ data: null }] });
    const client = makeClient(query);
    const stream = { client, filename: "postgresql.log", offset: 0, leftover: "" };

    await expect(readNewEntries("sess", stream)).resolves.toEqual([]);
  });
});
