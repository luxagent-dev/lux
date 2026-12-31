import {
  createHash,
  generateKeyPairSync,
  sign,
  X509Certificate,
} from "node:crypto";

// DER fields for a short-lived, self-signed loopback certificate. Node handles
// the keys, signature and X.509 parsing. Nothing is installed in a trust store.
function field(tag: number, ...parts: Buffer[]) {
  const data = Buffer.concat(parts);
  const n = data.length;
  const length = n < 128 ? [n] : n < 256 ? [129, n] : [130, n >> 8, n & 255];
  return Buffer.concat([Buffer.from([tag, ...length]), data]);
}

export function browserCertificate(now = Date.now()) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const sequence = (...values: Buffer[]) => field(48, ...values);
  const hex = (value: string) => Buffer.from(value, "hex");
  const time = (ms: number) =>
    field(
      23,
      Buffer.from(
        new Date(ms).toISOString().replace(/\D/g, "").slice(2, 14) + "Z",
      ),
    );
  const algorithm = sequence(hex("06082a8648ce3d040302")); // ecdsa-with-SHA256
  const name = sequence(
    field(49, sequence(hex("0603550403"), field(12, Buffer.from("localhost")))),
  );
  const names = sequence(field(135, Buffer.from([127, 0, 0, 1])));
  const extensions = field(
    163,
    sequence(sequence(hex("0603551d11"), field(4, names))),
  );
  const content = sequence(
    hex("a003020102"), // version 3
    hex("020101"), // one certificate per issuer
    algorithm,
    name,
    sequence(time(now - 60000), time(now + 86400000)),
    name,
    spki,
    extensions,
  );
  const signature = sign("sha256", content, privateKey);
  const cert = new X509Certificate(
    sequence(content, algorithm, field(3, Buffer.from([0]), signature)),
  );
  return {
    cert: cert.toString(),
    key: privateKey.export({ format: "pem", type: "pkcs8" }),
    hash: createHash("sha256").update(spki).digest("base64"),
  };
}
