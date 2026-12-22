// Port of remote_access/identity.py: Ed25519 proof-of-possession.
// Bun CryptoHasher has no Ed25519 sign; node:crypto Ed25519 keys
// (createPrivateKey with raw DER prefix) provide sign/verify.
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign as cryptoSign,
} from "node:crypto";

export class RelayProofError extends Error {}

function base64urlEncode(value: Uint8Array): string {
  return Buffer.from(value)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function base64urlDecode(value: string): Buffer {
  return Buffer.from(value.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

// DER prefix for Ed25519 private key (PKCS8) and public key (SPKI).
const ED25519_PKCS8_PREFIX = Buffer.from(
  "302e020100300506032b657004220420",
  "hex",
);
export class RelayKeyPair {
  private readonly privateKeyRaw: Uint8Array;

  private constructor(privateKeyRaw: Uint8Array) {
    this.privateKeyRaw = privateKeyRaw;
  }

  static generate(): RelayKeyPair {
    const { privateKey } = generateKeyPairSync("ed25519");
    const der = privateKey.export({ format: "der", type: "pkcs8" }) as Buffer;
    const raw = der.subarray(der.length - 32);
    return new RelayKeyPair(new Uint8Array(raw));
  }

  static fromPrivateBytes(value: Uint8Array): RelayKeyPair {
    if (value.length !== 32) {
      throw new Error("Ed25519 private key must be 32 bytes");
    }
    return new RelayKeyPair(new Uint8Array(value));
  }

  privateBytes(): Uint8Array {
    return this.privateKeyRaw;
  }

  private nodeKey() {
    return createPrivateKey({
      key: Buffer.concat([
        ED25519_PKCS8_PREFIX,
        Buffer.from(this.privateKeyRaw),
      ]),
      format: "der",
      type: "pkcs8",
    });
  }

  publicRaw(): Uint8Array {
    const pub = createPublicKey(this.nodeKey());
    const der = pub.export({ format: "der", type: "spki" }) as Buffer;
    return new Uint8Array(der.subarray(der.length - 32));
  }

  publicJwk(): Record<string, string> {
    return {
      crv: "Ed25519",
      kty: "OKP",
      x: base64urlEncode(this.publicRaw()),
    };
  }

  thumbprint(): string {
    const canonical = JSON.stringify(sortKeysDeep(this.publicJwk()));
    return base64urlEncode(
      new Uint8Array(createHash("sha256").update(canonical).digest()),
    );
  }

  createProof(
    method: string,
    target: string,
    accessToken: string,
    nonce: string,
    opts: { issuedAt?: number; proofId?: string } = {},
  ): string {
    const header = {
      alg: "EdDSA",
      jwk: this.publicJwk(),
      typ: "dpop+jwt",
    };
    const payload = {
      ath: tokenHash(accessToken),
      htm: method.toUpperCase(),
      htu: canonicalTarget(target),
      iat: opts.issuedAt ?? Math.floor(Date.now() / 1000),
      jti: opts.proofId ?? randomUUID(),
      nonce,
    };
    const signingInput = `${encodeJson(header)}.${encodeJson(payload)}`;
    const signature = cryptoSign(
      null,
      Buffer.from(signingInput, "ascii"),
      this.nodeKey(),
    );
    return `${signingInput}.${base64urlEncode(new Uint8Array(signature))}`;
  }
}

export function canonicalTarget(target: string): string {
  // Manual urlsplit parity: Python keeps the raw path (no dot-segment
  // normalization) and drops the query; the URL parser would
  // normalize "/a/../b" to "/b".
  const schemeMatch = target.match(/^([A-Za-z][A-Za-z0-9+.-]*):\/\//);
  if (!schemeMatch) {
    // Scheme-less or opaque targets: scheme check dominates when a
    // scheme prefix exists but is unsupported.
    const anyScheme = target.match(/^([A-Za-z][A-Za-z0-9+.-]*):/);
    if (
      anyScheme &&
      !["https", "wss", "http", "ws"].includes(anyScheme[1]!.toLowerCase())
    ) {
      throw new RelayProofError("Relay proof target scheme is invalid");
    }
    throw new RelayProofError("Relay proof target is invalid");
  }
  const scheme = schemeMatch[1]!.toLowerCase();
  if (!["https", "wss", "http", "ws"].includes(scheme)) {
    throw new RelayProofError("Relay proof target scheme is invalid");
  }
  const rest = target.slice(schemeMatch[0].length);
  if (rest.includes("#")) {
    throw new RelayProofError("Relay proof target is invalid");
  }
  const authorityEnd = rest.search(/[/?]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  let path = authorityEnd === -1 ? "" : rest.slice(authorityEnd);
  const queryStart = path.indexOf("?");
  if (queryStart !== -1) path = path.slice(0, queryStart);
  if (!path.startsWith("/")) path = "";
  if (authority.includes("@")) {
    throw new RelayProofError("Relay proof target is invalid");
  }
  let host: string;
  let port: number | null = null;
  if (authority.startsWith("[")) {
    const close = authority.indexOf("]");
    if (close === -1) {
      throw new RelayProofError("Relay proof target is invalid");
    }
    host = authority.slice(1, close);
    const tail = authority.slice(close + 1);
    if (tail.startsWith(":")) {
      port = parsePort(tail.slice(1));
    } else if (tail !== "") {
      throw new RelayProofError("Relay proof target is invalid");
    }
  } else {
    const colon = authority.lastIndexOf(":");
    if (colon !== -1) {
      host = authority.slice(0, colon);
      port = parsePort(authority.slice(colon + 1));
    } else {
      host = authority;
    }
  }
  if (!host) {
    throw new RelayProofError("Relay proof target is invalid");
  }
  const defaultPort: Record<string, string> = {
    http: "80",
    ws: "80",
    https: "443",
    wss: "443",
  };
  let netloc = host.toLowerCase();
  if (netloc.includes(":")) netloc = `[${netloc}]`;
  if (port !== null && String(port) !== defaultPort[scheme]) {
    netloc = `${netloc}:${port}`;
  }
  return `${scheme}://${netloc}${path || "/"}`;
}

function parsePort(raw: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Port could not be cast to integer value: '${raw}'`);
  }
  const port = Number(raw);
  if (port > 65535) {
    throw new Error("Port out of range 0-65535");
  }
  return port;
}

function tokenHash(token: string): string {
  return base64urlEncode(
    new Uint8Array(createHash("sha256").update(token, "utf8").digest()),
  );
}

function encodeJson(value: Record<string, unknown>): string {
  return base64urlEncode(
    new TextEncoder().encode(JSON.stringify(sortKeysDeep(value))),
  );
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (typeof value === "object" && value !== null) {
    const rec = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(rec).sort()) {
      out[key] = sortKeysDeep(rec[key]);
    }
    return out;
  }
  return value;
}
