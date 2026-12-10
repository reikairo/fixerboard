import {
  generateRegistrationOptions,
  generateAuthenticationOptions,
  verifyRegistrationResponse,
  verifyAuthenticationResponse,
} from "@simplewebauthn/server";
import type { IncomingMessage, ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { check, hash, secret, str, type Viewer } from "./input.ts";
import type { Database, Query, Row } from "./db.ts";

export function cookie(req: IncomingMessage, key: string) {
  return (
    (req.headers.cookie || "")
      .split(";")
      .map((s) => s.trim())
      .find((s) => s.startsWith(key + "="))
      ?.slice(key.length + 1) ?? ""
  );
}
export function cookies(origin: string) {
  const secure = origin.startsWith("https://");
  const key = (s: string) => (secure ? "__Host-" : "") + "fb_" + s;
  const write = (
    res: ServerResponse,
    name: string,
    value: string,
    age: number,
  ) => {
    const old = res.getHeader("Set-Cookie") || [];
    res.setHeader("Set-Cookie", [
      ...(Array.isArray(old) ? old : [String(old)]),
      key(name) +
        "=" +
        value +
        "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" +
        age +
        (secure ? "; Secure" : ""),
    ]);
  };
  return { key, write };
}
export function equalSecrets(a: string, b: string) {
  return timingSafeEqual(
    Buffer.from(hash(a), "hex"),
    Buffer.from(hash(b), "hex"),
  );
}
export function authService(
  db: Database,
  origin: string,
  owner: string,
  bootstrap: string,
) {
  const { key, write } = cookies(origin);
  const rpID = new URL(origin).hostname;
  async function viewer(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<Viewer | null> {
    const session = cookie(req, key("session"));
    if (
      session &&
      (
        await db.rows("SELECT id FROM tracker_sessions WHERE digest=$1", [
          hash(session),
        ])
      ).length
    ) {
      write(res, "session", session, 34560000);
      return { role: "owner", name: owner };
    }
    const guest = cookie(req, key("guest"));
    if (guest) {
      const [s] = await db.rows(
        "SELECT project FROM tracker_shares WHERE digest=$1",
        [hash(guest)],
      );
      if (s) return { role: "guest", project: s.project };
    }
    return null;
  }
  async function begin(
    kind: string,
    d: Row,
    res: ServerResponse,
    v: Viewer | null,
  ) {
    const register = kind === "register";
    const creds = await db.rows("SELECT id FROM tracker_credentials");
    if (register) {
      const first = creds.length === 0;
      check(
        (first &&
          bootstrap.length >= 32 &&
          equalSecrets(str(d.bootstrap ?? "", 256, false), bootstrap)) ||
          v?.role === "owner",
        "Registration is closed",
        403,
      );
    }
    const options = register
      ? await generateRegistrationOptions({
          rpID,
          rpName: "FixerBoard",
          userName: owner,
          userID: new Uint8Array(Buffer.from(hash(owner), "hex")),
          attestationType: "none",
          excludeCredentials: creds.map((c) => ({ id: c.id })),
          authenticatorSelection: {
            residentKey: "required",
            userVerification: "required",
          },
        })
      : await generateAuthenticationOptions({
          rpID,
          userVerification: "required",
        });
    const token = secret();
    const purpose = register && !creds.length ? "first" : kind;
    await db.transaction(async (q) => {
      await q.rows("LOCK TABLE tracker_challenges IN SHARE ROW EXCLUSIVE MODE");
      await q.rows("DELETE FROM tracker_challenges WHERE expires_at<now()");
      const [pending] = await q.rows(
        "SELECT count(*) AS total FROM tracker_challenges WHERE kind=$1",
        [purpose],
      );
      check(
        Number(pending.total) < 300,
        "Too many sign-in attempts. Try again later.",
        429,
      );
      await q.rows(
        "INSERT INTO tracker_challenges VALUES($1,$2,$3,now()+interval '5 minutes')",
        [hash(token), purpose, options.challenge],
      );
    });
    write(res, "challenge", token, 300);
    return options;
  }
  async function finish(
    kind: string,
    d: Row,
    req: IncomingMessage,
    res: ServerResponse,
    v: Viewer | null,
  ) {
    const [c] = await db.rows(
      "DELETE FROM tracker_challenges WHERE token=$1 AND expires_at>now() RETURNING kind,challenge",
      [hash(cookie(req, key("challenge")))],
    );
    check(
      c && (c.kind === kind || (kind === "register" && c.kind === "first")),
      "Sign-in request expired",
      401,
    );
    const common = {
      expectedChallenge: c.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
    };
    const newSession = secret();
    await db.transaction(async (q) => {
      if (kind === "register") {
        await q.rows("LOCK TABLE tracker_credentials IN EXCLUSIVE MODE");
        check(
          c.kind === "first"
            ? !(await q.rows("SELECT id FROM tracker_credentials LIMIT 1"))
                .length
            : v?.role === "owner",
          "Registration is closed",
          403,
        );
        const verified = await verifyRegistrationResponse({
          ...common,
          response: d as any,
        }).catch(() => null);
        check(
          verified?.verified && verified.registrationInfo,
          "Invalid passkey signature",
          401,
        );
        const cred = verified.registrationInfo.credential;
        await q.rows("INSERT INTO tracker_credentials VALUES ($1,$2,$3)", [
          cred.id,
          Buffer.from(cred.publicKey).toString("base64url"),
          cred.counter,
        ]);
      } else {
        const [cred] = await q.rows(
          "SELECT * FROM tracker_credentials WHERE id=$1 FOR UPDATE",
          [str(d.id, 2048)],
        );
        check(cred, "Passkey is not registered", 401);
        const verified = await verifyAuthenticationResponse({
          ...common,
          response: d as any,
          credential: {
            id: cred.id,
            publicKey: new Uint8Array(
              Buffer.from(cred.public_key, "base64url"),
            ),
            counter: Number(cred.counter),
          },
        }).catch(() => null);
        check(verified?.verified, "Invalid passkey signature", 401);
        await q.rows("UPDATE tracker_credentials SET counter=$2 WHERE id=$1", [
          cred.id,
          verified.authenticationInfo.newCounter,
        ]);
      }
      await q.rows("INSERT INTO tracker_sessions(digest,label) VALUES($1,$2)", [
        hash(newSession),
        String(req.headers["user-agent"] || "Browser").slice(0, 200),
      ]);
    });
    write(res, "challenge", "", 0);
    write(res, "session", newSession, 34560000);
    return { ok: true };
  }
  async function logout(req: IncomingMessage, res: ServerResponse) {
    await db.rows("DELETE FROM tracker_sessions WHERE digest=$1", [
      hash(cookie(req, key("session"))),
    ]);
    write(res, "session", "", 0);
    write(res, "guest", "", 0);
  }
  return { viewer, begin, finish, logout, key, write };
}
