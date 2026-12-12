import { createHash, randomBytes } from "node:crypto";

export class RequestError extends Error {
  status: number;
  conflicts?: number[];
  constructor(status: number, message: string, conflicts?: number[]) {
    super(message);
    this.status = status;
    this.conflicts = conflicts;
  }
}
export function check(ok: unknown, message: string, status = 400): asserts ok {
  if (!ok) throw new RequestError(status, message);
}
export function str(value: unknown, max = 200, required = true): string {
  check(
    typeof value === "string" && value.length <= max && !value.includes("\0"),
    "Invalid text field",
  );
  const s = value.trim();
  check(!required || s.length > 0, "Fill in the required field");
  return s;
}
export function integer(value: unknown, max = 2147483647, min = 1) {
  const n =
    typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  check(
    typeof n === "number" && Number.isSafeInteger(n) && n >= min && n <= max,
    "Invalid number",
  );
  return n;
}
export const secret = () => randomBytes(32).toString("base64url");
export const hash = (s: string | Buffer) =>
  createHash("sha256").update(s).digest("hex");
export type Member = { role: "owner" | "agent"; name: string };
export type Guest = { role: "guest"; project: string };
export type Viewer = Member | Guest | Maintainer;
export type Maintainer = { role: "maintainer"; project: string; name: string; id: number };
export function projectScoped(v: Viewer): v is Guest | Maintainer {
  return v.role === "guest" || v.role === "maintainer";
}
