import { UserError } from "./project.ts";

export const QUANTITIES = {
  daily_users: "People active per day",
  requests_per_user_per_day: "Requests each makes per day",
  peak_to_average: "Peak rate divided by average rate",
  latency_ms: "Average time to serve a request, in ms",
  db_calls_per_request: "Database calls per request",
  db_call_ms: "Average time a connection is held per call, in ms",
  instances: "Running instances",
  pool_per_instance: "Database connections per instance",
  db_max_connections: "Connections the database allows",
  writes_per_request: "Rows or objects written per request",
  bytes_per_write: "Stored bytes per write, with indexes and copies",
  retention_days: "Days the data is kept",
  availability_target: "Promised availability, for example 0.999",
} as const;
export type Quantity = keyof typeof QUANTITIES;

export interface Input {
  name: Quantity;
  value: number;
  source: "repo" | "user" | "assumed";
}
export interface LoadRequest {
  inputs: Input[];
  /** Attempts at each layer between the user and the last dependency. */
  attempts_per_layer?: number[];
  /** Availability of each dependency a request needs. */
  dependency_availability?: number[];
  growth?: number[];
}
export interface Figure {
  name: string;
  value: number;
  unit: string;
  formula: string;
  /** Inputs behind this figure that nobody has confirmed. */
  assumed: Quantity[];
}

const tidy = (value: number) => Number(value.toPrecision(3));

/** Arithmetic only. It never says what will break: that needs limits which someone has measured. */
export function estimateLoad(request: LoadRequest) {
  const given = new Map(request.inputs.map((input) => [input.name, input]));
  if (given.size !== request.inputs.length) throw new UserError("Each input may appear once.");
  const at = (growth: number) => {
    const figures: Figure[] = [];
    const add = (name: string, unit: string, formula: string, needs: Quantity[], compute: (...values: number[]) => number) => {
      if (!needs.every((need) => given.has(need))) return;
      const values = needs.map((need) => given.get(need)!.value * (need === "daily_users" ? growth : 1));
      figures.push({ name, unit, formula, value: tidy(compute(...values)), assumed: needs.filter((need) => given.get(need)!.source === "assumed") });
    };
    const rate = ["daily_users", "requests_per_user_per_day"] as const;
    const peak = [...rate, "peak_to_average"] as const;
    add("average_rate", "requests/s", "users x requests / 86400", [...rate], (u, r) => (u! * r!) / 86_400);
    add("peak_rate", "requests/s", "average rate x peak factor", [...peak], (u, r, p) => (u! * r! * p!) / 86_400);
    add("requests_in_flight", "at once", "peak rate x latency (Little's law)", [...peak, "latency_ms"], (u, r, p, l) => (u! * r! * p! * l!) / 86_400_000);
    add("db_connections_busy", "at once", "peak rate x calls x time per call", [...peak, "db_calls_per_request", "db_call_ms"], (u, r, p, c, t) => (u! * r! * p! * c! * t!) / 86_400_000);
    add("stored_per_day", "GB", "users x requests x writes x bytes", [...rate, "writes_per_request", "bytes_per_write"], (u, r, w, b) => (u! * r! * w! * b!) / 1e9);
    add("stored_at_retention", "GB", "stored per day x days kept", [...rate, "writes_per_request", "bytes_per_write", "retention_days"], (u, r, w, b, d) => (u! * r! * w! * b! * d!) / 1e9);
    add("pool_total", "connections", "instances x pool", ["instances", "pool_per_instance"], (i, p) => i! * p!);
    return figures;
  };
  const now = at(1);
  const value = (name: string) => now.find((figure) => figure.name === name)?.value;
  const target = given.get("availability_target")?.value;
  if (target !== undefined && (target <= 0 || target >= 1)) throw new UserError("availability_target is a fraction between 0 and 1, for example 0.999.");
  const availability = request.dependency_availability?.reduce((product, each) => product * each, 1);
  const limit = given.get("db_max_connections")?.value;
  const compared: string[] = [];
  const pool = value("pool_total");
  if (limit !== undefined && pool !== undefined) compared.push(`Pools can open ${pool} connections; the database allows ${limit}. ${pool > limit ? "Over the limit." : "Within the limit."}`);
  if (target !== undefined && availability !== undefined) {
    compared.push(`Dependencies in series give at most ${(availability * 100).toFixed(3)}%; the target is ${(target * 100).toFixed(3)}%. ${availability < target ? "The target cannot be met while each request needs all of them." : "The target is possible."}`);
  }
  return {
    now,
    growth: (request.growth ?? [10, 100]).map((factor) => ({ factor, figures: at(factor) })),
    worst_case_calls_per_request: request.attempts_per_layer?.reduce((product, each) => product * each, 1),
    error_budget_minutes_per_30_days: target === undefined ? undefined : tidy((1 - target) * 30 * 24 * 60),
    compared,
    unconfirmed: request.inputs.filter((input) => input.source === "assumed").map((input) => input.name),
  };
}
