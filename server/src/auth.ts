// Login check. The browser sends its Privy access token as `Authorization: Bearer <token>`.
// The token is an ES256 JWT, so it is checked offline against the app's public verification key.
// No App Secret is needed here: never put one in this server's .env.
import { importSPKI, jwtVerify } from "jose";

export interface Auth {
  /** Returns the Privy user id (did:privy:...) or throws. */
  verify(token: string): Promise<string>;
}

export function privyAuth(appId: string, verificationKeyPem: string): Auth {
  let key: Promise<CryptoKey> | null = null;
  // .env files often hold the PEM on one line with literal "\n"
  const pem = verificationKeyPem.replace(/\\n/g, "\n").trim();
  return {
    async verify(token) {
      key ??= importSPKI(pem, "ES256");
      const { payload } = await jwtVerify(token, await key, { issuer: "privy.io", audience: appId, algorithms: ["ES256"] });
      if (typeof payload.sub !== "string" || !payload.sub) throw new Error("token has no subject");
      return payload.sub;
    },
  };
}
