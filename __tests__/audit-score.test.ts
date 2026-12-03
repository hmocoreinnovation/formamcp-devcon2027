import { describe, expect, it } from "vitest";
import { RED_FLAGS, scoreOf } from "../audit/flags";

describe("project scorecard (the written penalty standard)", () => {
  it("starts at 100 and takes each flag's points per finding, up to the flag's cap", () => {
    // Member with no role: 3 points each. Admins outside VDC/Core: 5 each, capped at 20.
    const s = scoreOf([
      { id: "no_role", count: 2 },
      { id: "admins_outside_team", count: 10 },
    ]);
    expect(s.lost).toEqual([
      { id: "admins_outside_team", points: 20 },
      { id: "no_role", points: 6 },
    ]);
    expect(s.score).toBe(74);
    expect(s.grade).toBe("C");
  });

  it("a clean project scores 100 (A) and the score never goes below zero", () => {
    expect(scoreOf([])).toEqual({ score: 100, grade: "A", lost: [] });
    const all = scoreOf(RED_FLAGS.map((f) => ({ id: f.id, count: 999 })));
    expect(all.score).toBe(0);
    expect(all.grade).toBe("F");
  });

  it("an out-of-date crawl costs nothing: it says how far to trust the score, it is not the project's fault", () => {
    expect(scoreOf([{ id: "stale_crawl", count: 1 }]).score).toBe(100);
  });

  it("every flag states its points and cap, and the caps add up to more than 100", () => {
    for (const f of RED_FLAGS) {
      expect(f.points).toBeGreaterThanOrEqual(0);
      expect(f.cap).toBeGreaterThanOrEqual(f.points);
    }
    expect(RED_FLAGS.reduce((n, f) => n + f.cap, 0)).toBeGreaterThan(100);
  });
});
