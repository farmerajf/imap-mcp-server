import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";

// A test authenticator with real P-256 signatures and standard WebAuthn CBOR,
// so the production checks run through the actual SimpleWebAuthn package.

const b64 = (value: Uint8Array | string) => Buffer.from(value).toString("base64url");
const digest = (value: Uint8Array | string) => createHash("sha256").update(value).digest();

interface CreationOptions {
  challenge: string;
  rp: { id?: string };
  user: { id: string };
}

interface RequestOptions {
  challenge: string;
  rpId?: string;
}

export interface ClientDataOverrides {
  origin?: string;
  type?: string;
  challenge?: string;
  crossOrigin?: boolean;
}

export interface AuthenticatorOptions {
  origin: string;
  /** Sign with flags that say the user wasn't verified (no Face ID) */
  skipUserVerification?: boolean;
  /** Keep the signature counter at 0, as iCloud Keychain passkeys do */
  zeroCounter?: boolean;
}

export function createAuthenticator(options: AuthenticatorOptions) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const credentialId = randomBytes(32);
  let userHandle: string | undefined;
  let counter = 0;
  const cose = Buffer.from(
    isoCBOR.encode(
      new Map<number, number | Uint8Array>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(jwk.x!, "base64url")],
        [-3, Buffer.from(jwk.y!, "base64url")],
      ]),
    ),
  );
  let skipUserVerification = options.skipUserVerification ?? false;
  const uvFlag = () => (skipUserVerification ? 0 : 0x04);

  const clientData = (type: string, challenge: string, overrides: ClientDataOverrides) =>
    Buffer.from(JSON.stringify({ type, challenge, origin: options.origin, crossOrigin: false, ...overrides }));

  return {
    id: b64(credentialId),

    /** Sign later responses as if Face ID or Touch ID were skipped */
    skipUserVerification() {
      skipUserVerification = true;
    },

    registration(opts: CreationOptions, overrides: ClientDataOverrides & { fmt?: string } = {}) {
      userHandle = opts.user.id;
      const length = Buffer.alloc(2);
      length.writeUInt16BE(credentialId.length);
      const authData = Buffer.concat([
        digest(opts.rp.id!),
        Buffer.from([0x41 | uvFlag()]),
        Buffer.alloc(4),
        Buffer.alloc(16),
        length,
        credentialId,
        cose,
      ]);
      const { fmt = "none", ...clientOverrides } = overrides;
      const attestation = isoCBOR.encode(
        new Map<string, unknown>([
          ["fmt", fmt],
          ["authData", authData],
          ["attStmt", new Map()],
        ]) as never,
      );
      return {
        id: b64(credentialId),
        rawId: b64(credentialId),
        type: "public-key",
        clientExtensionResults: {},
        response: {
          clientDataJSON: b64(clientData("webauthn.create", opts.challenge, clientOverrides)),
          attestationObject: b64(attestation),
          transports: ["internal", "hybrid"],
        },
      };
    },

    assertion(opts: RequestOptions, overrides: ClientDataOverrides & { userHandle?: string } = {}) {
      const count = Buffer.alloc(4);
      if (!options.zeroCounter) count.writeUInt32BE(++counter);
      const authData = Buffer.concat([digest(opts.rpId!), Buffer.from([0x01 | uvFlag()]), count]);
      const { userHandle: handleOverride, ...clientOverrides } = overrides;
      const data = clientData("webauthn.get", opts.challenge, clientOverrides);
      return {
        id: b64(credentialId),
        rawId: b64(credentialId),
        type: "public-key",
        clientExtensionResults: {},
        response: {
          clientDataJSON: b64(data),
          authenticatorData: b64(authData),
          signature: b64(sign("sha256", Buffer.concat([authData, digest(data)]), privateKey)),
          userHandle: handleOverride ?? userHandle,
        },
      };
    },
  };
}
