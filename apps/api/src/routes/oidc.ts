import type { FastifyInstance } from "fastify";
import * as oidc from "openid-client";
import { prisma, redis } from "../context.js";

const stateCookie = "__Host-openreview-oidc-state";
const ticketCookie = "__Host-openreview-oidc-ticket";
const cookieOptions = {
  path: "/",
  secure: true,
  httpOnly: true,
  sameSite: "lax" as const
};
const attemptTtl = 300;
const ticketTtl = 60;
const keyPattern = /^[A-Za-z0-9_-]{43}$/;

type LoginAttempt = { verifier: string; nonce: string };

async function resolveUser(issuer: string, subject: string, verifiedEmail?: string) {
  const where = { issuer_subject: { issuer, subject } };
  const existing = await prisma.oidcIdentity.findUnique({ where, select: { userId: true } });
  if (existing) return existing.userId;
  if (!verifiedEmail) return;

  const user = await prisma.user.findUnique({
    where: {
      email: verifiedEmail.toLowerCase(),
      passwordHash: null,
      inviteTokens: { some: { usedAt: null, expiresAt: { gt: new Date() } } }
    },
    select: { id: true }
  });
  if (!user) return;
  const identity = await prisma.oidcIdentity.upsert({
    where,
    create: { issuer, subject, userId: user.id },
    update: {},
    select: { userId: true }
  });
  return identity.userId;
}

export async function registerOidcRoutes(app: FastifyInstance) {
  const {
    OIDC_ISSUER: issuer,
    OIDC_CLIENT_ID: clientId,
    OIDC_CLIENT_SECRET: clientSecret,
    OIDC_PUBLIC_ORIGIN: origin
  } = process.env;

  const configured = [issuer, clientId, clientSecret, origin].some(Boolean);
  app.get("/auth/oidc/status", async (_request, reply) =>
    reply.header("Cache-Control", "no-store").send({ enabled: configured })
  );
  if (!configured) return;
  if (!issuer || !clientId || !clientSecret || !origin) {
    throw new Error("OIDC requires OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET, and OIDC_PUBLIC_ORIGIN");
  }

  const issuerUrl = new URL(issuer);
  const publicUrl = new URL(origin);
  if (issuerUrl.protocol !== "https:" || issuerUrl.username || issuerUrl.password
      || issuerUrl.search || issuerUrl.hash || publicUrl.protocol !== "https:" || publicUrl.origin !== origin) {
    throw new Error("OIDC requires an HTTPS issuer and a bare HTTPS public origin");
  }

  const callbackUrl = new URL("/api/auth/oidc/callback", publicUrl);
  let discovery: Promise<oidc.Configuration> | undefined;
  const client = () => {
    discovery ??= oidc.discovery(issuerUrl, clientId, clientSecret, oidc.ClientSecretBasic(clientSecret), {
      execute: [oidc.enableNonRepudiationChecks]
    })
      .catch((error: unknown) => {
        discovery = undefined;
        throw error;
      });
    return discovery;
  };

  app.get("/auth/oidc/start", async (request, reply) => {
    reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer");
    try {
      const config = await client();
      const state = oidc.randomState();
      const attempt: LoginAttempt = {
        verifier: oidc.randomPKCECodeVerifier(),
        nonce: oidc.randomNonce()
      };
      const url = oidc.buildAuthorizationUrl(config, {
        redirect_uri: callbackUrl.href,
        scope: "openid email profile",
        state,
        nonce: attempt.nonce,
        code_challenge: await oidc.calculatePKCECodeChallenge(attempt.verifier),
        code_challenge_method: "S256"
      });
      await redis.set(`openreview:oidc:state:${state}`, JSON.stringify(attempt), "EX", attemptTtl);
      reply.setCookie(stateCookie, state, { ...cookieOptions, maxAge: attemptTtl });
      return reply.redirect(url.href);
    } catch {
      request.log.warn("OIDC authorization could not be started");
      return reply.redirect(`${origin}/login?oidc=error`);
    }
  });

  app.get("/auth/oidc/callback", async (request, reply) => {
    reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer")
      .clearCookie(stateCookie, cookieOptions).clearCookie(ticketCookie, cookieOptions);
    const state = request.cookies[stateCookie];
    try {
      const currentUrl = new URL(callbackUrl);
      currentUrl.search = new URL(request.url, publicUrl).search;
      if (!state || !keyPattern.test(state) || state !== currentUrl.searchParams.get("state")) {
        return reply.redirect(`${origin}/login?oidc=error`);
      }
      const stored = await redis.getdel(`openreview:oidc:state:${state}`);
      if (!stored) return reply.redirect(`${origin}/login?oidc=error`);
      const attempt: LoginAttempt = JSON.parse(stored);
      const result = await oidc.authorizationCodeGrant(await client(), currentUrl, {
        pkceCodeVerifier: attempt.verifier,
        expectedState: state,
        expectedNonce: attempt.nonce,
        idTokenExpected: true
      });
      const claims = result.claims();
      if (!claims) return reply.redirect(`${origin}/login?oidc=error`);
      const verifiedEmail = claims.email_verified === true && typeof claims.email === "string"
        ? claims.email : undefined;
      const userId = await resolveUser(claims.iss, claims.sub, verifiedEmail);
      if (!userId) return reply.redirect(`${origin}/login?oidc=unassigned`);

      const ticket = oidc.randomState();
      await redis.set(`openreview:oidc:ticket:${ticket}`, userId, "EX", ticketTtl);
      reply.setCookie(ticketCookie, ticket, { ...cookieOptions, maxAge: ticketTtl });
      return reply.redirect(`${origin}/login?oidc=complete`);
    } catch {
      request.log.warn("OIDC callback did not complete");
      return reply.redirect(`${origin}/login?oidc=error`);
    }
  });

  app.post("/auth/oidc/session", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    if (request.headers.origin !== origin) {
      return reply.code(403).send({ error: "Invalid sign-in origin" });
    }
    reply.clearCookie(ticketCookie, cookieOptions);
    const ticket = request.cookies[ticketCookie];
    const userId = ticket && keyPattern.test(ticket)
      ? await redis.getdel(`openreview:oidc:ticket:${ticket}`) : null;
    const user = userId && await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, name: true }
    });
    if (!user) return reply.code(401).send({ error: "Sign-in expired. Start again." });
    return { user, token: app.jwt.sign({ id: user.id, email: user.email }) };
  });
}
