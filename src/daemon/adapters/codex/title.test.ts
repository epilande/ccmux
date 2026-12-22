import { describe, expect, it } from "bun:test";
import { codexTitleThreadId } from "./title";

const FULL = "01a29cce-8f4c-7080-96d6-ec6ce1f29ab4";
const CUT = "01a29cce-8f4c-7080-96d6-ec6ce";

describe("codexTitleThreadId", () => {
  it("reads the id after the thread name and project, as setup lays it out", () => {
    expect(codexTitleThreadId(`lab-tests | proj | ${CUT}...`)).toBe(CUT);
    expect(codexTitleThreadId(`proj | ${CUT}...`)).toBe(CUT);
  });

  it("reads it while working, waiting on approval, or listening", () => {
    expect(codexTitleThreadId(`⠋ lab-tests | proj | ${CUT}...`)).toBe(CUT);
    expect(codexTitleThreadId(`[ ! ] Action Required | proj | ${CUT}...`)).toBe(
      CUT,
    );
    expect(codexTitleThreadId(`● ${CUT}...`)).toBe(CUT);
  });

  it("reads it wherever a custom title puts it", () => {
    expect(codexTitleThreadId(`${CUT}... | proj`)).toBe(CUT);
    expect(codexTitleThreadId(`⠋ ${CUT}... | proj`)).toBe(CUT);
    expect(codexTitleThreadId(`${CUT}... ⠋ | proj`)).toBe(CUT);
  });

  it("reads an uncut id", () => {
    expect(codexTitleThreadId(`proj | ${FULL}`)).toBe(FULL);
  });

  it("prefers the id item over a thread named after another session", () => {
    const other = "019a3c2e-7b41-7d10-9f3e-2c5b8a6d4e1f";
    expect(codexTitleThreadId(`${other} | proj | ${CUT}...`)).toBe(CUT);
  });

  it("ignores an id a thread name only mentions", () => {
    expect(codexTitleThreadId(`look at ${FULL} | proj`)).toBeNull();
    expect(codexTitleThreadId(`${FULL} is stuck | proj`)).toBeNull();
  });

  it("returns null when the title has no id", () => {
    for (const title of [null, undefined, "", "proj", "lab-tests | proj"]) {
      expect(codexTitleThreadId(title)).toBeNull();
    }
  });
});
