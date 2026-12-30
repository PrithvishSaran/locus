import { randomBytes } from "node:crypto";
import type { FetchLike, OAuthClientInformationContext, OAuthClientMetadata, OAuthClientProvider, OAuthDiscoveryState, StoredOAuthClientInformation, StoredOAuthTokens } from "@modelcontextprotocol/client";
import { assertPublicUrl, isPrivateAddress } from "../tools/net";
import type { Secrets } from "./secrets";

export interface AuthRecord {
  /** Client registrations by authorization server, with the redirect address they were registered for. */
  clients?: Record<string, { info: StoredOAuthClientInformation; redirect: string }>;
  /** A client the user created. Tied to the first authorization server it is used with, and never sent to another. */
  own?: { id: string; secret?: string; issuer?: string };
  tokens?: StoredOAuthTokens;
  verifier?: string;
  discovery?: OAuthDiscoveryState;
}

export const isLoopback = (host: string) => /^(?:localhost|127(?:\.\d+){3}|\[?::1\]?)$/i.test(host);

/** Remote servers need https. Plain http is accepted only on this computer or the local network. */
export function checkServerUrl(text: string): URL {
  let u: URL;
  try {
    u = new URL(text.trim());
  } catch {
    throw new Error("that is not a web address");
  }
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const local = isLoopback(u.hostname) || host.endsWith(".local") || (/^[\d.]+$|:/.test(host) && isPrivateAddress(host));
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) throw new Error("the address must start with https://");
  if (u.username || u.password) throw new Error("leave user names and passwords out of the address");
  return u;
}

/**
 * fetch for one connector. The user chose the server's own address; every other address (sign-in metadata, token
 * endpoints, redirects) is chosen by the server, so it must be public https, or local when the server itself is.
 */
export function guardedFetch(server: URL): FetchLike {
  const check = async (u: URL) => {
    if (u.origin === server.origin) return;
    if (isLoopback(server.hostname) && isLoopback(u.hostname)) return;
    if (u.protocol !== "https:") throw new Error(`refused an insecure address from the server: ${u.origin}`);
    await assertPublicUrl(u);
  };
  return async (input, init) => {
    let url = new URL(String(input));
    await check(url);
    if (init?.redirect) return fetch(url, init);
    const method = (init?.method ?? "GET").toUpperCase();
    for (let hop = 0; hop < 4; hop++) {
      const res = await fetch(url, { ...init, redirect: "manual" });
      const to = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      if (!to) return res;
      const next = new URL(to, url);
      if (method !== "GET" || next.origin !== url.origin) {
        // Credentials and request bodies never follow a redirect to another place.
        const headers = new Headers(init?.headers);
        if (method !== "GET" || headers.has("authorization")) throw new Error(`the server redirected to ${next.origin}, which is not allowed`);
      }
      await check(next);
      url = next;
    }
    throw new Error("too many redirects");
  };
}

/** One account's sign-in state. The SDK drives it; Locus stores it encrypted and shows the sign-in page to the user. */
export class AccountAuth implements OAuthClientProvider {
  /** The sign-in address and its state token, once the SDK has built them. */
  pending: { url: URL; state: string } | null = null;
  readonly sdkLogger;
  private lastState = "";

  constructor(
    private secrets: Secrets,
    private key: string,
    private o: { redirectUrl: string; scope?: string; googleIssuer?: string; log: (m: string) => void },
  ) {
    const quiet = () => {};
    this.sdkLogger = { debug: quiet, info: quiet, log: quiet, warn: (...a: unknown[]) => o.log(`sign-in ${key}: ${String(a[0])}`), error: (...a: unknown[]) => o.log(`sign-in ${key}: ${String(a[0])}`) };
  }

  record(): AuthRecord {
    return this.secrets.get<AuthRecord>(this.key) ?? {};
  }
  update(patch: Partial<AuthRecord>) {
    this.secrets.set(this.key, { ...this.record(), ...patch });
  }

  get redirectUrl() {
    return this.o.redirectUrl;
  }
  get clientMetadata(): OAuthClientMetadata {
    const methods = this.record().discovery?.authorizationServerMetadata?.token_endpoint_auth_methods_supported;
    return {
      client_name: "Locus",
      redirect_uris: [this.o.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      // Locus is a public client, but some services only register clients with a secret.
      ...(methods && !methods.includes("none") ? {} : { token_endpoint_auth_method: "none" }),
      application_type: "native",
      ...(this.o.scope ? { scope: this.o.scope } : {}),
    } as OAuthClientMetadata;
  }

  clientInformation(ctx?: OAuthClientInformationContext): StoredOAuthClientInformation | undefined {
    const r = this.record();
    if (r.own) {
      if (this.o.googleIssuer && ctx && new URL(ctx.issuer).origin !== this.o.googleIssuer) throw new Error("Google's server named another sign-in service; stopped");
      if (ctx && r.own.issuer && r.own.issuer !== ctx.issuer) throw new Error(`this server now names another sign-in service (${ctx.issuer}). Remove the connector and add it again if you trust that`);
      if (ctx && !r.own.issuer) this.update({ own: { ...r.own, issuer: ctx.issuer } });
      return { client_id: r.own.id, ...(r.own.secret ? { client_secret: r.own.secret } : {}), ...(ctx ? { issuer: ctx.issuer } : {}) } as StoredOAuthClientInformation;
    }
    const c = ctx ? r.clients?.[ctx.issuer] : undefined;
    return c?.redirect === this.o.redirectUrl ? c.info : undefined;
  }
  saveClientInformation(info: StoredOAuthClientInformation, ctx?: OAuthClientInformationContext) {
    if (ctx) this.update({ clients: { ...this.record().clients, [ctx.issuer]: { info, redirect: this.o.redirectUrl } } });
  }

  tokens() {
    return this.record().tokens;
  }
  saveTokens(tokens: StoredOAuthTokens) {
    // Google repeats the refresh token only on a fresh consent.
    const old = this.record().tokens;
    this.update({ tokens: { ...tokens, refresh_token: tokens.refresh_token ?? old?.refresh_token, scope: tokens.scope ?? old?.scope }, verifier: undefined });
  }

  state() {
    return (this.lastState = randomBytes(24).toString("base64url"));
  }
  redirectToAuthorization(url: URL) {
    if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) throw new Error("the sign-in address is not secure");
    if (this.o.googleIssuer) {
      // Without these Google gives no refresh token, and the user would have to sign in every hour.
      url.searchParams.set("access_type", "offline");
      url.searchParams.set("prompt", "consent");
    }
    this.pending = { url, state: this.lastState };
  }
  saveCodeVerifier(verifier: string) {
    this.update({ verifier });
  }
  codeVerifier() {
    const v = this.record().verifier;
    if (!v) throw new Error("this sign-in was not started here; start it again");
    return v;
  }
  saveDiscoveryState(discovery: OAuthDiscoveryState) {
    this.update({ discovery });
  }
  discoveryState() {
    return this.record().discovery;
  }

  /** One Google sign-in serves several Google servers, so its token is not tied to a single one. */
  get validateResourceURL() {
    return this.o.googleIssuer ? async () => undefined : undefined;
  }

  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery") {
    const r = this.record();
    if (scope === "all" || scope === "tokens") delete r.tokens;
    if (scope === "all" || scope === "client") delete r.clients;
    if (scope === "all" || scope === "verifier") delete r.verifier;
    if (scope === "all" || scope === "discovery") delete r.discovery;
    this.secrets.set(this.key, r);
  }
}
