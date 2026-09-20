import { describe, it, expect, afterEach, vi } from "vitest";

// MAX_CONCURRENT_SESSIONS is computed once at module load from
// process.env.SPHURANA_MAX_SESSIONS. It used to be `Number(...) || 10`,
// which was wrong for every input that wasn't already a normal positive
// integer — these cover what a deployer setting it to something else gets.
//
// Each of these was a reproduced bug before the fix:
//   - "0" silently became 10 (0 is falsy), with no signal it was ignored;
//   - a negative value crashed the FIRST login for that role with an
//     uncaught TypeError out of the /login handler, because the eviction
//     loop's condition stayed true past an empty array and
//     `const [oldest] = [].shift()` throws;
//   - "2.5" was taken literally, giving a hard cap of 2 with no rounding.
const ORIGINAL_ENV = { ...process.env };

async function freshModuleWithCap(value) {
  vi.resetModules();
  if (value === undefined) delete process.env.SPHURANA_MAX_SESSIONS;
  else process.env.SPHURANA_MAX_SESSIONS = value;
  const mod = await import("../server/activeSessions.js");
  const { envNumberProblems } = await import("../server/envNumbers.js");
  return { ...mod, problems: envNumberProblems() };
}

describe("activeSessions — MAX_CONCURRENT_SESSIONS configuration boundaries", () => {
  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.resetModules();
  });

  it("uses the default of 10 when nothing is configured, with no complaint", async () => {
    const { MAX_CONCURRENT_SESSIONS, problems } = await freshModuleWithCap(undefined);
    expect(MAX_CONCURRENT_SESSIONS).toBe(10);
    expect(problems).toEqual([]);
  });

  it("honours a normal positive integer", async () => {
    const { MAX_CONCURRENT_SESSIONS, problems } = await freshModuleWithCap("3");
    expect(MAX_CONCURRENT_SESSIONS).toBe(3);
    expect(problems).toEqual([]);
  });

  it("treats an empty value as unset rather than as zero", async () => {
    const { MAX_CONCURRENT_SESSIONS, problems } = await freshModuleWithCap("");
    expect(MAX_CONCURRENT_SESSIONS).toBe(10);
    expect(problems).toEqual([]);
  });

  describe("invalid values fall back safely AND are reported", () => {
    // The reporting half is the point. Falling back quietly is what made the
    // original "0" bug invisible: the deployer's setting was discarded and
    // nothing anywhere said so. requireEnv.js turns these into a refusal to
    // start (see tests/requireEnv.test.js).
    it("0 is refused rather than silently becoming the default", async () => {
      const { MAX_CONCURRENT_SESSIONS, problems } = await freshModuleWithCap("0");
      expect(MAX_CONCURRENT_SESSIONS).toBe(10);
      expect(problems.join()).toMatch(/SPHURANA_MAX_SESSIONS must be between 1 and 1000 \(got 0\)/);
    });

    it("a negative value is reported, not applied", async () => {
      const { MAX_CONCURRENT_SESSIONS, problems } = await freshModuleWithCap("-1");
      expect(MAX_CONCURRENT_SESSIONS).toBe(10);
      expect(problems.join()).toMatch(/must be between 1 and 1000 \(got -1\)/);
    });

    it("a fraction is reported as such, rather than silently floored", async () => {
      const { MAX_CONCURRENT_SESSIONS, problems } = await freshModuleWithCap("2.5");
      expect(MAX_CONCURRENT_SESSIONS).toBe(10);
      expect(problems.join()).toMatch(/whole number, not a fraction/);
    });

    it("a non-numeric value is reported", async () => {
      const { MAX_CONCURRENT_SESSIONS, problems } = await freshModuleWithCap("not-a-number");
      expect(MAX_CONCURRENT_SESSIONS).toBe(10);
      expect(problems.join()).toMatch(/must be a number/);
    });

    it("an absurdly large value is reported rather than defeating the cap's purpose", async () => {
      const { MAX_CONCURRENT_SESSIONS, problems } = await freshModuleWithCap("100000");
      expect(MAX_CONCURRENT_SESSIONS).toBe(10);
      expect(problems.join()).toMatch(/must be between 1 and 1000/);
    });
  });

  describe("registerSession never crashes, whatever the cap was set to", () => {
    // The original failure wasn't a bad cap in the abstract — it was a
    // TypeError thrown synchronously out of the /login handler on the first
    // login for that role, after the password had already been accepted.
    for (const bad of ["-1", "-5", "0", "2.5", "garbage"]) {
      it(`survives a first login with SPHURANA_MAX_SESSIONS=${JSON.stringify(bad)}`, async () => {
        const { registerSession } = await freshModuleWithCap(bad);
        expect(() => registerSession("sess-1", "developer")).not.toThrow();
      });
    }

    it("in the real login path, a login completes cleanly rather than throwing", async () => {
      // Mirrors auth.js's `for (const evictedId of registerSession(...))`,
      // which has nothing catching a synchronous throw from registerSession.
      const { registerSession } = await freshModuleWithCap("-1");
      const simulateLoginPostAuth = async (sessionId, role) => {
        for (const evictedId of registerSession(sessionId, role)) void evictedId;
        return { ok: true };
      };
      await expect(simulateLoginPostAuth("sess-1", "developer")).resolves.toEqual({ ok: true });
    });

    it("eviction still works normally once a valid cap is configured", async () => {
      const { registerSession, activeSessionCount } = await freshModuleWithCap("2");
      registerSession("s0", "developer");
      registerSession("s1", "developer");
      expect(activeSessionCount("developer")).toBe(2);
      expect(registerSession("s2", "developer")).toEqual(["s0"]);
      expect(activeSessionCount("developer")).toBe(2);
    });
  });
});
