import { describe, it, expect } from "vitest";
import { getLogStream, setLogStream, clearLogStream, allLogStreams } from "../server/logStreamStore.js";

describe("logStreamStore", () => {
  it("getLogStream returns null (not undefined) for a session with no active stream", () => {
    expect(getLogStream("no-such-session")).toBeNull();
  });

  it("setLogStream then getLogStream round-trips the exact state object", () => {
    const state = { status: "active", offset: 100 };
    setLogStream("s1", state);
    expect(getLogStream("s1")).toBe(state);
  });

  it("clearLogStream removes the entry", () => {
    setLogStream("s2", { status: "active" });
    clearLogStream("s2");
    expect(getLogStream("s2")).toBeNull();
  });

  it("allLogStreams enumerates every active session's [id, state] pair", () => {
    clearLogStream("s3");
    clearLogStream("s4");
    setLogStream("s3", { status: "active", tag: "three" });
    setLogStream("s4", { status: "pending_restart", tag: "four" });
    const map = new Map(allLogStreams());
    expect(map.get("s3").tag).toBe("three");
    expect(map.get("s4").tag).toBe("four");
  });
});
