import assert from "node:assert/strict";
import { test } from "node:test";
import { estimateLoad, type Input } from "../src/load.ts";

const input = (name: Input["name"], value: number, source: Input["source"] = "user"): Input => ({ name, value, source });

test("the arithmetic is right and assumptions stay visible", () => {
  const result = estimateLoad({
    inputs: [
      input("daily_users", 864_000), input("requests_per_user_per_day", 100), input("peak_to_average", 3, "assumed"), input("latency_ms", 200),
      input("instances", 40, "repo"), input("pool_per_instance", 10, "repo"), input("db_max_connections", 100, "repo"), input("availability_target", 0.999),
    ],
    attempts_per_layer: [4, 4, 4], dependency_availability: [0.999, 0.999, 0.999],
  });
  const figure = (name: string) => result.now.find((f) => f.name === name)!;
  assert.deepEqual([figure("average_rate").value, figure("peak_rate").value, figure("requests_in_flight").value], [1000, 3000, 600]);
  assert.deepEqual([figure("average_rate").assumed, figure("peak_rate").assumed], [[], ["peak_to_average"]]);
  assert.equal(result.growth[1]!.figures.find((f) => f.name === "peak_rate")!.value, 300_000);
  assert.equal(result.worst_case_calls_per_request, 64);
  assert.equal(result.error_budget_minutes_per_30_days, 43.2);
  assert.match(result.compared[0]!, /400 connections.*allows 100.*Over the limit/);
  assert.match(result.compared[1]!, /cannot be met/);
});

test("figures without their inputs are left out, not guessed", () => {
  const result = estimateLoad({ inputs: [input("daily_users", 10), input("requests_per_user_per_day", 1)] });
  assert.deepEqual(result.now.map((f) => f.name), ["average_rate"]);
  assert.throws(() => estimateLoad({ inputs: [input("availability_target", 99.9)] }), /fraction/);
});
