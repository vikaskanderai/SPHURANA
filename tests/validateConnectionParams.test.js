import { describe, it, expect } from "vitest";
import {
  assertValidConnectionParams,
  assertValidDatabaseName,
  InvalidConnectionParamsError,
} from "../server/validateConnectionParams.js";

const valid = { host: "h", database: "d", user: "u", password: "p" };

describe("assertValidConnectionParams", () => {
  it("does not throw for a fully valid body", () => {
    expect(() => assertValidConnectionParams(valid)).not.toThrow();
  });

  it("does not throw when password is omitted entirely (optional)", () => {
    const { password, ...rest } = valid;
    expect(() => assertValidConnectionParams(rest)).not.toThrow();
  });

  it("does not throw when password is explicitly null", () => {
    expect(() => assertValidConnectionParams({ ...valid, password: null })).not.toThrow();
  });

  for (const field of ["host", "database", "user"]) {
    it(`throws InvalidConnectionParamsError when ${field} is an array`, () => {
      expect(() => assertValidConnectionParams({ ...valid, [field]: ["x"] })).toThrow(InvalidConnectionParamsError);
    });

    it(`throws InvalidConnectionParamsError when ${field} is a plain object`, () => {
      expect(() => assertValidConnectionParams({ ...valid, [field]: { a: 1 } })).toThrow(InvalidConnectionParamsError);
    });

    it(`throws InvalidConnectionParamsError when ${field} is a number`, () => {
      expect(() => assertValidConnectionParams({ ...valid, [field]: 42 })).toThrow(InvalidConnectionParamsError);
    });

    it(`throws InvalidConnectionParamsError when ${field} is a boolean`, () => {
      expect(() => assertValidConnectionParams({ ...valid, [field]: true })).toThrow(InvalidConnectionParamsError);
    });

    it(`throws InvalidConnectionParamsError when ${field} is missing`, () => {
      const { [field]: _omit, ...rest } = valid;
      expect(() => assertValidConnectionParams(rest)).toThrow(InvalidConnectionParamsError);
    });

    it(`throws InvalidConnectionParamsError when ${field} is an empty string`, () => {
      expect(() => assertValidConnectionParams({ ...valid, [field]: "" })).toThrow(InvalidConnectionParamsError);
    });
  }

  it("throws InvalidConnectionParamsError when password is a non-string (object)", () => {
    expect(() => assertValidConnectionParams({ ...valid, password: { x: 1 } })).toThrow(InvalidConnectionParamsError);
  });

  it("throws InvalidConnectionParamsError when password is a number", () => {
    expect(() => assertValidConnectionParams({ ...valid, password: 12345 })).toThrow(InvalidConnectionParamsError);
  });

  it("throws InvalidConnectionParamsError (not a generic TypeError) when body itself is undefined", () => {
    expect(() => assertValidConnectionParams(undefined)).toThrow(InvalidConnectionParamsError);
  });

  it("throws InvalidConnectionParamsError when body is null", () => {
    expect(() => assertValidConnectionParams(null)).toThrow(InvalidConnectionParamsError);
  });
});

// Regression coverage for a real, reproduced process crash: a database name
// can arrive on its own rather than inside a connection form — `?db=` on a
// query string, or `{ db }` in a JSON body — and reaches `new Pool({
// database })` just as directly. Express turns a repeated query key
// (`?db=x&db=y`) into an ARRAY with nobody asking for it, which pg's
// serializer then hands to Buffer.byteLength, throwing inside a socket
// callback where neither a try/catch nor the pool's own 'error' handler can
// reach it — killing the process for every session, not just the requester.
describe("assertValidDatabaseName", () => {
  it("accepts an ordinary database name", () => {
    expect(() => assertValidDatabaseName("sphurana_test")).not.toThrow();
  });

  it("rejects an array, as produced by a repeated ?db=x&db=y query string", () => {
    expect(() => assertValidDatabaseName(["x", "y"])).toThrow(InvalidConnectionParamsError);
  });

  it("rejects an object, as produced by a ?db[a]=1 query string or a crafted JSON body", () => {
    expect(() => assertValidDatabaseName({ a: "1" })).toThrow(InvalidConnectionParamsError);
  });

  it("rejects a number", () => {
    expect(() => assertValidDatabaseName(42)).toThrow(InvalidConnectionParamsError);
  });

  it("rejects an empty string", () => {
    expect(() => assertValidDatabaseName("")).toThrow(InvalidConnectionParamsError);
  });

  it("rejects undefined and null", () => {
    expect(() => assertValidDatabaseName(undefined)).toThrow(InvalidConnectionParamsError);
    expect(() => assertValidDatabaseName(null)).toThrow(InvalidConnectionParamsError);
  });
});
