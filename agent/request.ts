import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { signedMessage } from "../src/machine.ts";

const {
  FIXERBOARD_ORIGIN: origin,
  FIXERBOARD_DEVICE: device,
  FIXERBOARD_ACTOR: actor,
  FIXERBOARD_SIGNER: signer,
  FIXERBOARD_SEALED_KEY: key,
} = process.env;
if (!origin || !device || !actor || !signer || !key)
  throw new Error(
    "Configure origin, device, actor, signer and sealed-key path",
  );
const base = new URL(origin);
const loopback =
  base.protocol === "http:" &&
  ["127.0.0.1", "localhost"].includes(base.hostname);
if ((base.protocol !== "https:" && !loopback) || base.origin !== origin)
  throw new Error("HTTPS is required outside loopback");
const [method, endpoint] = process.argv.slice(2);
if (!["GET", "POST"].includes(method) || !endpoint?.startsWith("/api/"))
  throw new Error(
    "Usage: node agent/request.ts GET|POST '/api/…' (POST reads JSON from stdin)",
  );
const url = new URL("/agent" + endpoint, origin);
if (!url.pathname.startsWith("/agent/api/") || url.hash)
  throw new Error("Invalid API path");
const body = method === "POST" ? readFileSync(0) : Buffer.alloc(0);
const time = String(Math.floor(Date.now() / 1000)),
  nonce = randomBytes(24).toString("base64url");
const input = signedMessage(
  origin,
  method,
  url.pathname + url.search,
  device,
  actor,
  time,
  nonce,
  body,
);
const signature = Buffer.from(
  execFileSync(signer, ["sign", key], { input, encoding: "utf8" }).trim(),
  "base64",
).toString("base64url");
const response = await fetch(url, {
  method,
  redirect: "error",
  signal: AbortSignal.timeout(60000),
  headers: {
    "Content-Type": "application/json",
    "X-FB-Device": device,
    "X-FB-Actor": Buffer.from(actor).toString("base64url"),
    "X-FB-Time": time,
    "X-FB-Nonce": nonce,
    "X-FB-Signature": signature,
  },
  body: method === "POST" ? body : undefined,
});
console.log(await response.text());
if (!response.ok) process.exitCode = 1;
