/**
 * The settings custom workspace apps need (D#473 FA-01), spelled once so the host routing and the token signer name them the same way. Names only: no value is
 * read here (`apps/web/env-manifest.ts` describes each one and the env report names every one that is missing). With any of them missing the app host and the
 * app tokens are off and reported; the rest of the product is unaffected.
 */
export const APP_ENV = {
  /** The registrable domain the apps' own origins hang under, one subdomain per install. */
  usercontentDomain: "FX_USERCONTENT_DOMAIN",
  /** The Ed25519 private key (PKCS#8 PEM) that signs app tokens. Its own key, never shared with the runner or git ticket keys. */
  tokenSigningKeyPem: "FX_APP_TOKEN_SIGNING_KEY_PEM",
  /** The id the signed tokens name their key by. */
  tokenKeyId: "FX_APP_TOKEN_KEY_ID",
  /** The previous public key as a JWK, kept while a rotation is in flight so tokens signed before it still verify. */
  tokenPreviousPublicJwk: "FX_APP_TOKEN_PREVIOUS_PUBLIC_JWK",
} as const;
