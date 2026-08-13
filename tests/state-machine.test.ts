import { describe, expect, it } from "vitest";
import { StateMachine } from "../src/core/state-machine.js";

type S = "IDLE" | "RUNNING" | "DONE" | "FAILED";
type E = "START" | "FINISH" | "FAIL";

const transitions: Record<E, Partial<Record<S, S>>> = {
  START: { IDLE: "RUNNING" },
  FINISH: { RUNNING: "DONE" },
  FAIL: { IDLE: "FAILED", RUNNING: "FAILED" },
};

describe("StateMachine (PRD §22)", () => {
  it("transitions along valid edges", () => {
    const sm = new StateMachine<S, E>({ initial: "IDLE", states: ["IDLE", "RUNNING", "DONE", "FAILED"], transitions });
    sm.transition("START");
    expect(sm.current).toBe("RUNNING");
    sm.transition("FINISH");
    expect(sm.current).toBe("DONE");
  });

  it("rejects invalid transitions", () => {
    const sm = new StateMachine<S, E>({ initial: "IDLE", states: ["IDLE", "RUNNING", "DONE", "FAILED"], transitions });
    expect(() => sm.transition("FINISH")).toThrow();
  });

  it("honours guards and hooks", () => {
    const log: string[] = [];
    const sm = new StateMachine<S, E>({
      initial: "IDLE",
      states: ["IDLE", "RUNNING", "DONE", "FAILED"],
      transitions,
      guard: (from, ev) => !(from === "IDLE" && ev === "FAIL"),
      onEnter: (from, to) => log.push(`enter:${from}->${to}`),
      onExit: (from, to) => log.push(`exit:${from}->${to}`),
    });
    sm.tryTransition("FAIL");
    expect(sm.current).toBe("IDLE");
    sm.transition("START");
    expect(log).toEqual(["exit:IDLE->RUNNING", "enter:IDLE->RUNNING"]);
  });

  it("keeps a transition history", () => {
    const sm = new StateMachine<S, E>({ initial: "IDLE", states: ["IDLE", "RUNNING", "DONE", "FAILED"], transitions });
    sm.transition("START");
    sm.transition("FINISH");
    expect(sm.getHistory().map((h) => h.event)).toEqual(["START", "FINISH"]);
  });
});
