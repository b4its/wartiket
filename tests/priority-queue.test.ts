import { describe, expect, it } from "vitest";
import { PriorityRequestQueue, Priority } from "../src/core/priority-queue.js";
import { sleep } from "../src/utils/time.js";

describe("Priority request queue (PRD §34, §35)", () => {
  it("runs P0 checkout before lower priorities", async () => {
    const q = new PriorityRequestQueue(1);
    const order: string[] = [];
    q.push(Priority.P4_BACKGROUND, "bg", async () => {
      await sleep(20);
      order.push("bg");
    });
    q.push(Priority.P0_CHECKOUT, "checkout", async () => {
      order.push("checkout");
    });
    await q.idle();
    expect(order).toEqual(["checkout", "bg"]);
  });

  it("bounds concurrency (PRD §35)", async () => {
    const q = new PriorityRequestQueue(1);
    let concurrent = 0;
    let maxConcurrent = 0;
    for (let i = 0; i < 5; i++) {
      q.push(Priority.P2_AVAILABILITY, `a${i}`, async () => {
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await sleep(10);
        concurrent--;
      });
    }
    await q.idle();
    expect(maxConcurrent).toBe(1);
  });

  it("clear() drops queued tasks (kill switch, PRD §45)", async () => {
    const q = new PriorityRequestQueue(1);
    let ran = 0;
    q.push(Priority.P2_AVAILABILITY, "first", async () => {
      await sleep(20);
      ran++;
    });
    for (let i = 0; i < 10; i++) {
      q.push(Priority.P2_AVAILABILITY, `queued${i}`, async () => {
        ran++;
      });
    }
    await sleep(5);
    q.clear();
    await q.idle();
    expect(ran).toBe(1); // only the in-flight task ran
  });
});
