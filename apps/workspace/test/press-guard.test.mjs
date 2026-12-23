// guardPresses (apps/_lib/dom.js): a run of clicks or taps presses a button once; a press after a quiet gap is a new one.
// No DOM library in this package: the guard only needs addEventListener and the event's own fields.
import { expect, it } from "vitest";
import { guardPresses } from "../apps/_lib/dom.js";

it("presses once for a run of clicks, also where the browser restarts its count, and again after a quiet gap", () => {
  const on = {};
  guardPresses({ addEventListener: (type, fn) => (on[type] = fn) });
  let presses = 0;
  const click = (detail, timeStamp) => {
    let dropped = false;
    on.click({ detail, timeStamp, target: { closest: () => ({}) }, preventDefault: () => (dropped = true), stopPropagation: () => {} });
    if (!dropped) presses++;
  };
  [1, 2, 3, 1, 2, 3, 1].forEach((detail, n) => click(detail, 1000 + n * 200));
  expect(presses).toBe(1);
  click(1, 2200 + 500); // half a second after the last of the run
  expect(presses).toBe(2);
  click(0, 2701); // a keyboard press is not part of a run of clicks
  click(0, 2702);
  expect(presses).toBe(4);
});
