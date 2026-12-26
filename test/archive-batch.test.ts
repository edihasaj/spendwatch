import { expect, test } from "bun:test";
import { batches } from "../src/archive-batch";

test("rejects nonpositive batch sizes before grouping", () => {
  const nonempty = [1];
  // Stop the original loop on its first iteration so the regression fails promptly.
  nonempty.slice = () => { throw new Error("Unexpected slice during batch validation"); };

  for (const size of [0, -1]) {
    for (const values of [nonempty, []]) {
      const group = () => batches(values, size);
      expect(group).toThrow(RangeError);
      expect(group).toThrow(/batch size must be greater than zero/i);
    }
  }
});

test("preserves valid batch grouping", () => {
  expect(batches([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  expect(batches([], 2)).toEqual([]);

  const values = Array.from({ length: 201 }, (_, index) => index);
  expect(batches(values)).toEqual([values.slice(0, 200), [200]]);
});
