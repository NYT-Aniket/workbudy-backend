import { createPublicKey, verify } from "node:crypto"

const isDevelopmentAuth = process.env.TRINIVA_DEV_MODE === "true"
const accessIssuer = process.env.TRINIVA_ACCESS_ISSUER?.replace(/\/+$/, "")
const accessAudience = process.env.TRINIVA_ACCESS_AUD
let keySet
let keySetExpiresAt = 0

if (isDevelopmentAuth && process.env.NODE_ENV === "production") {
  throw new Error("TRINIVA_DEV_MODE cannot be enabled in production.")
}

export function assertAccessConfiguration() {
  if (isDevelopmentAuth) return

  if (!accessIssuer || !accessAudience) {
    throw new Error(
      "Set TRINIVA_ACCESS_ISSUER and TRINIVA_ACCESS_AUD, or enable TRINIVA_DEV_MODE for local-only development.",
    )
  }

  const issuerUrl = new URL(accessIssuer)
  if (
    issuerUrl.protocol !== "https:" ||
    !issuerUrl.hostname.endsWith(".cloudflareaccess.com")
  ) {
    throw new Error("TRINIVA_ACCESS_ISSUER must be an HTTPS Cloudflare Access team issuer.")
  }
}

const getHeader = (headers, name) => {
  const value = headers?.[name] ?? headers?.[name.toLowerCase()]
  return Array.isArray(value) ? value[0] : value
}

const parseSegment = (segment) => {
  try {
    return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"))
  } catch {
    throw new Error("Malformed Access token.")
  }
}

async function getJwks(forceRefresh = false) {
  if (!forceRefresh && keySet && Date.now() < keySetExpiresAt) return keySet

  const response = await fetch(`${accessIssuer}/cdn-cgi/access/certs`, {
    signal: AbortSignal.timeout(5000),
  })
  if (!response.ok) throw new Error(`Could not load Cloudflare Access keys (${response.status}).`)

  const body = await response.json()
  if (!Array.isArray(body.keys)) throw new Error("Cloudflare Access returned an invalid key set.")

  keySet = body.keys
  keySetExpiresAt = Date.now() + 10 * 60 * 1000
  return keySet
}

async function verifyAccessToken(token) {
  if (typeof token !== "string" || token.length > 16384) {
    throw new Error("Missing or invalid Access token.")
  }

  const parts = token.split(".")
  if (parts.length !== 3) throw new Error("Malformed Access token.")

  const header = parseSegment(parts[0])
  const claims = parseSegment(parts[1])
  if (header.alg !== "RS256" || typeof header.kid !== "string") {
    throw new Error("Unsupported Access token signing method.")
  }

  let jwks = await getJwks()
  let jwk = jwks.find((candidate) => candidate.kid === header.kid)
  if (!jwk) {
    jwks = await getJwks(true)
    jwk = jwks.find((candidate) => candidate.kid === header.kid)
  }
  if (!jwk) throw new Error("Access token signing key was not found.")

  const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`)
  const signature = Buffer.from(parts[2], "base64url")
  const publicKey = createPublicKey({ key: jwk, format: "jwk" })
  if (!verify("RSA-SHA256", signingInput, publicKey, signature)) {
    throw new Error("Access token signature is invalid.")
  }

  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
  const now = Math.floor(Date.now() / 1000)
  if (
    claims.iss !== accessIssuer ||
    !audiences.includes(accessAudience) ||
    typeof claims.exp !== "number" ||
    claims.exp <= now ||
    (typeof claims.nbf === "number" && claims.nbf > now) ||
    typeof claims.email !== "string"
  ) {
    throw new Error("Access token claims are invalid.")
  }

  return {
    email: claims.email.trim().toLowerCase(),
    name: typeof claims.name === "string" ? claims.name : claims.email.split("@")[0],
  }
}

export async function resolveIdentity(headers, auth = {}) {
  if (isDevelopmentAuth) {
    const email = String(
      getHeader(headers, "x-triniva-dev-email") ?? auth.devEmail ?? "",
    ).trim().toLowerCase()

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null
    return { email, name: email.split("@")[0] }
  }

  const token = getHeader(headers, "cf-access-jwt-assertion")
  if (!token) return null
  return verifyAccessToken(token)
}

export const developmentAuthEnabled = isDevelopmentAuth
