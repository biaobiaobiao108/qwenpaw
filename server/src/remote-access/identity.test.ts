import { describe, expect, test } from "bun:test";
import { RelayKeyPair, RelayProofError, canonicalTarget } from "./identity.ts";

const FIXED_KEY = new Uint8Array(Array.from({ length: 32 }, (_, i) => i));

describe("RelayKeyPair matches Python cryptography output", () => {
  test("public JWK and thumbprint are byte-identical", () => {
    const key = RelayKeyPair.fromPrivateBytes(FIXED_KEY);
    expect(key.publicJwk()).toEqual({
      crv: "Ed25519",
      kty: "OKP",
      x: "A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg",
    });
    expect(key.thumbprint()).toBe(
      "1IG2tMH7J2wbJZnOf8LJzQitKf7LMvoAElsuDMVM54Y",
    );
  });

  test("createProof matches Python with fixed iat/jti", () => {
    const key = RelayKeyPair.fromPrivateBytes(FIXED_KEY);
    const proof = key.createProof(
      "GET",
      "wss://relay.example.com/ws?x=1",
      "ticket123",
      "nonce456",
      { issuedAt: 1700000000, proofId: "fixed-id" },
    );
    expect(proof).toBe(
      "eyJhbGciOiJFZERTQSIsImp3ayI6eyJjcnYiOiJFZDI1NTE5Iiwia3R5IjoiT0tQIiwieCI6IkE2RUh2X1BPRUw0ZGNOMFk1MHZBbVdmazFqQ2JwUTFmSGR5R1pCSlZNYmcifSwidHlwIjoiZHBvcCtqd3QifQ.eyJhdGgiOiJBZElPQm1XZ3QwenE2YUdoWjk4R3h4d0hhcThKbFFmTzJIVGRZY2lHRVlNIiwiaHRtIjoiR0VUIiwiaHR1Ijoid3NzOi8vcmVsYXkuZXhhbXBsZS5jb20vd3MiLCJpYXQiOjE3MDAwMDAwMDAsImp0aSI6ImZpeGVkLWlkIiwibm9uY2UiOiJub25jZTQ1NiJ9.EKw5gy7wUV04IVfTpibOmQIBQDbj3jbS4VlBJ1ehmWAs-miYk0a29JbQJuXPxDKumT3eH48DXScTauoDPg8YBg",
    );
  });

  test("privateBytes round-trips", () => {
    const key = RelayKeyPair.fromPrivateBytes(FIXED_KEY);
    expect(key.privateBytes()).toEqual(FIXED_KEY);
    expect(() => RelayKeyPair.fromPrivateBytes(new Uint8Array(31))).toThrow(
      "must be 32 bytes",
    );
  });
});

describe("canonicalTarget matches Python _canonical_target", () => {
  test("keeps raw path, drops query, strips default port", () => {
    expect(canonicalTarget("https://EXAMPLE.com:443/a/../b?y=2")).toBe(
      "https://example.com/a/../b",
    );
    expect(canonicalTarget("https://example.com")).toBe("https://example.com/");
    expect(canonicalTarget("ws://localhost:80")).toBe("ws://localhost/");
    expect(canonicalTarget("https://[::1]:8443/p")).toBe(
      "https://[::1]:8443/p",
    );
    expect(canonicalTarget("wss://relay.example.com/ws?x=1")).toBe(
      "wss://relay.example.com/ws",
    );
  });

  test("rejects credentials, fragments, bad schemes", () => {
    expect(() => canonicalTarget("http://user:pw@example.com/x")).toThrow(
      RelayProofError,
    );
    expect(() => canonicalTarget("ftp://example.com/x")).toThrow(
      "Relay proof target scheme is invalid",
    );
    expect(() => canonicalTarget("https://example.com/x#frag")).toThrow(
      RelayProofError,
    );
  });
});
