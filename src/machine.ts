import { createPublicKey, verify } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { Database } from "./db.ts";
import { check, hash, type Member } from "./input.ts";

export type Machines = Record<string, string>;
export function signedMessage(
  origin: string,
  method: string,
  path: string,
  device: string,
  actor: string,
  time: string,
  nonce: string,
  body: Buffer,
) {
  return Buffer.from(
    JSON.stringify([
      "FixerBoard/1",
      origin,
      method,
      path,
      device,
      actor,
      time,
      nonce,
      hash(body),
    ]),
  );
}

export async function authenticateMachine(
  db: Database,
  keys: Machines,
  origin: string,
  method: string,
  path: string,
  headers: IncomingHttpHeaders,
  body: Buffer,
): Promise<Member> {
  const read = (key: string) => String(headers["x-fb-" + key] ?? "");
  const device = read("device"),
    encodedActor = read("actor"),
    time = read("time"),
    nonce = read("nonce");
  const actor = Buffer.from(encodedActor, "base64url").toString("utf8");
  check(
    !headers.cookie &&
      !headers.origin &&
      /^[\w.-]{1,80}$/.test(device) &&
      Object.hasOwn(keys, device),
    "Device is not registered",
    401,
  );
  check(
    actor.length > 0 &&
      actor.length <= 100 &&
      actor === actor.trim() &&
      !/[\x00-\x1f\x7f]/.test(actor) &&
      Buffer.from(actor).toString("base64url") === encodedActor,
    "Invalid actor name",
    401,
  );
  check(
    /^\d{10}$/.test(time) &&
      Math.abs(Date.now() / 1000 - Number(time)) <= 90 &&
      /^[\w-]{32}$/.test(nonce),
    "Signature expired",
    401,
  );
  const key = createPublicKey(keys[device]);
  const message = signedMessage(
    origin,
    method,
    path,
    device,
    actor,
    time,
    nonce,
    body,
  );
  check(
    key.asymmetricKeyType === "ec" &&
      key.asymmetricKeyDetails?.namedCurve === "prime256v1" &&
      verify(
        "sha256",
        message,
        key,
        Buffer.from(read("signature"), "base64url"),
      ),
    "Invalid device signature",
    401,
  );
  const used = await db.transaction(async (q) => {
    await q.rows("DELETE FROM tracker_nonces WHERE expires_at<now()");
    return q.rows(
      "INSERT INTO tracker_nonces(device,nonce,expires_at) VALUES($1,$2,now()+interval '4 minutes') ON CONFLICT DO NOTHING RETURNING nonce",
      [device, nonce],
    );
  });
  check(used.length, "Request was already processed", 409);
  return { role: "agent", name: actor };
}
