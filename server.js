import express from "express"
import { createServer } from "node:http"
import { randomBytes, createHash } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { Server } from "socket.io"
import { YSocketIO } from "y-socket.io/dist/server"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { assertAccessConfiguration, developmentAuthEnabled, resolveIdentity } from "./access.js"
import { createTerminalManager } from "./terminal.js"
import { createWorkspaceManager, WORKSPACE_ID } from "./workspace.js"

assertAccessConfiguration()

const BACKEND_DIRECTORY = path.dirname(fileURLToPath(import.meta.url))
const DATA_DIRECTORY = path.resolve(
  process.env.TRINIVA_DATA_DIR || path.join(BACKEND_DIRECTORY, "data"),
)
const OWNER_EMAIL = (process.env.TRINIVA_OWNER_EMAIL || "").trim().toLowerCase()
const PUBLIC_URL = process.env.TRINIVA_PUBLIC_URL
const ALLOWED_ORIGINS = (
  process.env.TRINIVA_ALLOWED_ORIGINS ||
  (developmentAuthEnabled
    ? "http://localhost:5173,http://127.0.0.1:5173"
    : "")
)
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean)

if (!OWNER_EMAIL || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(OWNER_EMAIL)) {
  throw new Error("Set TRINIVA_OWNER_EMAIL to the Cloudflare Access email for the workspace owner.")
}
if (!developmentAuthEnabled && ALLOWED_ORIGINS.length === 0) {
  throw new Error("Set TRINIVA_ALLOWED_ORIGINS to the exact Triniva application origin.")
}
if (!developmentAuthEnabled && !PUBLIC_URL) {
  throw new Error("Set TRINIVA_PUBLIC_URL to the HTTPS application URL used in team invitations.")
}
if (PUBLIC_URL) {
  const publicUrl = new URL(PUBLIC_URL)
  if (
    publicUrl.protocol !== "https:" &&
    !(developmentAuthEnabled && ["localhost", "127.0.0.1"].includes(publicUrl.hostname))
  ) {
    throw new Error("TRINIVA_PUBLIC_URL must use HTTPS outside local development.")
  }
  if (ALLOWED_ORIGINS.length > 0 && !ALLOWED_ORIGINS.includes(publicUrl.origin)) {
    throw new Error("TRINIVA_PUBLIC_URL must match one of TRINIVA_ALLOWED_ORIGINS.")
  }
}

fs.mkdirSync(DATA_DIRECTORY, { recursive: true })
const database = new DatabaseSync(path.join(DATA_DIRECTORY, "triniva.sqlite"))
database.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS members (
    email TEXT PRIMARY KEY,
    role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'editor')),
    joined_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS invites (
    token_hash TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'editor')),
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
`)
database
  .prepare("INSERT OR IGNORE INTO members (email, role, joined_at) VALUES (?, 'owner', ?)")
  .run(OWNER_EMAIL, new Date().toISOString())

const app = express()
const httpServer = createServer(app)
const io = new Server(httpServer, {
  cors: {
    origin: ALLOWED_ORIGINS,
    methods: ["GET", "POST"],
    credentials: true,
  },
  maxHttpBufferSize: 1024 * 1024,
})
const workspace = createWorkspaceManager(DATA_DIRECTORY)
const terminal = createTerminalManager()
const activeSockets = new Map()
const terminalNamespace = io.of("/terminal")
const terminalRoom = WORKSPACE_ID
let terminalDriver = null
let terminalDriverLastInputAt = 0
let terminalHistory = ""
let runtimeSyncTimer = null
let runtimeSyncPromise = null
let runtimeStartPromise = null
const TERMINAL_HISTORY_LIMIT = 100_000
const DRIVER_IDLE_MS = 30_000

const getMember = (email) =>
  database.prepare("SELECT email, role, joined_at AS joinedAt FROM members WHERE email = ?").get(email)

const rememberSocket = (socket, identity) => {
  socket.data.identity = identity
  const sockets = activeSockets.get(identity.email) || new Set()
  sockets.add(socket)
  activeSockets.set(identity.email, sockets)
  socket.once("disconnect", () => {
    sockets.delete(socket)
    if (sockets.size === 0) activeSockets.delete(identity.email)
    if (terminalDriver?.socketId === socket.id) {
      terminalDriver = null
      terminalDriverLastInputAt = 0
      terminalNamespace.to(terminalRoom).emit("terminal:driver", null)
    }
  })
}

const disconnectMember = (email) => {
  const sockets = activeSockets.get(email)
  if (!sockets) return
  for (const socket of sockets) socket.disconnect(true)
  activeSockets.delete(email)
}

async function authenticatedIdentity(headers, auth) {
  const identity = await resolveIdentity(headers, auth)
  if (!identity) return null
  const member = getMember(identity.email)
  if (!member) return { ...identity, role: null }
  return { ...identity, role: member.role }
}

const requireIdentity = async (req, res, next) => {
  try {
    const identity = await authenticatedIdentity(req.headers, {})
    if (!identity) return res.status(401).json({ error: "Sign in through Triniva's team access." })
    req.identity = identity
    next()
  } catch (error) {
    console.error("Access identity verification failed:", error)
    res.status(401).json({ error: "Could not verify your team sign-in." })
  }
}

const requireMember = (req, res, next) => {
  if (!req.identity?.role) {
    return res.status(403).json({ error: "Your account is not a member of this workspace." })
  }
  next()
}

const requireOwner = (req, res, next) => {
  if (req.identity?.role !== "owner") {
    return res.status(403).json({ error: "Only the workspace owner can manage team access." })
  }
  next()
}

const normalizeEmail = (email) =>
  typeof email === "string" ? email.trim().toLowerCase() : ""

app.disable("x-powered-by")
app.use(express.json({ limit: "1mb" }))
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff")
  res.setHeader("Referrer-Policy", "same-origin")
  next()
})

app.get("/health", (_req, res) => res.status(200).json({ status: "ok" }))

app.get("/api/me", requireIdentity, requireMember, (req, res) => {
  res.json({
    email: req.identity.email,
    name: req.identity.name,
    role: req.identity.role,
    owner: req.identity.role === "owner",
  })
})

app.get("/api/team", requireIdentity, requireMember, requireOwner, (_req, res) => {
  const members = database
    .prepare("SELECT email, role, joined_at AS joinedAt FROM members ORDER BY joined_at")
    .all()
  const invites = database
    .prepare(
      "SELECT email, role, created_at AS createdAt, expires_at AS expiresAt FROM invites ORDER BY created_at DESC",
    )
    .all()
  res.json({ members, invites })
})

app.post("/api/team/invites", requireIdentity, requireMember, requireOwner, (req, res) => {
  const email = normalizeEmail(req.body?.email)
  const role = req.body?.role
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: "Enter a valid email address." })
  }
  if (!["admin", "editor", "viewer"].includes(role)) {
    return res.status(400).json({ error: "Choose an allowed team role." })
  }
  if (getMember(email)) return res.status(409).json({ error: "That person is already a team member." })

  const token = randomBytes(32).toString("base64url")
  const now = new Date()
  const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString()
  database
    .prepare(
      "INSERT OR REPLACE INTO invites (token_hash, email, role, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(
      createHash("sha256").update(token).digest("hex"),
      email,
      role,
      req.identity.email,
      now.toISOString(),
      expiresAt,
    )

  const baseUrl = PUBLIC_URL || req.get("origin") || `${req.protocol}://${req.get("host")}`
  res.status(201).json({
    email,
    role,
    expiresAt,
    inviteUrl: `${baseUrl.replace(/\/+$/, "")}/?invite=${encodeURIComponent(token)}`,
  })
})

app.post("/api/team/invites/accept", requireIdentity, (req, res) => {
  const token = req.body?.token
  if (typeof token !== "string" || token.length < 32 || token.length > 128) {
    return res.status(400).json({ error: "The invite link is invalid." })
  }

  const tokenHash = createHash("sha256").update(token).digest("hex")
  const invite = database
    .prepare("SELECT email, role, expires_at AS expiresAt FROM invites WHERE token_hash = ?")
    .get(tokenHash)
  if (!invite || invite.email !== req.identity.email) {
    return res.status(403).json({ error: "This invite is invalid or belongs to another account." })
  }
  if (Date.parse(invite.expiresAt) <= Date.now()) {
    database.prepare("DELETE FROM invites WHERE token_hash = ?").run(tokenHash)
    return res.status(410).json({ error: "This invite has expired. Ask the owner for a new one." })
  }

  database
    .prepare("INSERT OR IGNORE INTO members (email, role, joined_at) VALUES (?, ?, ?)")
    .run(req.identity.email, invite.role, new Date().toISOString())
  database.prepare("DELETE FROM invites WHERE token_hash = ?").run(tokenHash)
  res.status(201).json({ joined: true, role: invite.role })
})

app.delete("/api/team/invites/:email", requireIdentity, requireMember, requireOwner, (req, res) => {
  const email = normalizeEmail(req.params.email)
  const result = database.prepare("DELETE FROM invites WHERE email = ?").run(email)
  if (result.changes === 0) return res.status(404).json({ error: "Invite not found." })
  res.status(204).end()
})

app.delete("/api/team/members/:email", requireIdentity, requireMember, requireOwner, (req, res) => {
  const email = normalizeEmail(req.params.email)
  if (email === OWNER_EMAIL) {
    return res.status(400).json({ error: "The workspace owner cannot be removed." })
  }
  const result = database.prepare("DELETE FROM members WHERE email = ?").run(email)
  if (result.changes === 0) return res.status(404).json({ error: "Team member not found." })

  disconnectMember(email)
  res.status(204).end()
})

app.get("/api/workspace/status", requireIdentity, requireMember, (_req, res) => {
  const saved = workspace.getSnapshotStatus()
  res.json({
    ...saved,
    previewPort: terminal.previewPort,
    previewUrl: process.env.TRINIVA_PREVIEW_URL || `http://localhost:${terminal.previewPort}`,
    runtimeRunning: terminalDriver !== null || terminal.isRunning,
    runtimeSyncError: workspace.getRuntimeSyncError?.() ?? null,
  })
})

app.post("/api/workspace/save", requireIdentity, requireMember, requireOwner, async (_req, res) => {
  try {
    if (!(await syncRuntimeFiles())) {
      return res.status(409).json({ error: "Could not synchronize runtime files before saving." })
    }
    const result = workspace.saveSnapshot()
    res.json({ ...result, message: "Workspace snapshot saved on this server." })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    res.status(409).json({ error: message })
  }
})

const frontendDirectory = path.resolve(BACKEND_DIRECTORY, "..", "Frontend", "dist")
if (fs.existsSync(frontendDirectory)) {
  app.use(express.static(frontendDirectory, { index: false }))
  app.get(/^(?!\/api\/|\/health$|\/socket\.io\/).*/, (_req, res) => {
    res.sendFile(path.join(frontendDirectory, "index.html"))
  })
}

const ysocketio = new YSocketIO(io, {
  authenticate: async (handshake) => {
    try {
      if (handshake.auth?.devEmail && developmentAuthEnabled) {
        handshake.headers["x-triniva-dev-email"] = handshake.auth.devEmail
      }
      const identity = await authenticatedIdentity(handshake.headers, handshake.auth)
      if (!identity?.role) return false
      handshake.auth = { ...handshake.auth, trinivaIdentity: identity }
      return true
    } catch (error) {
      console.error("Socket identity verification failed:", error)
      return false
    }
  },
})
ysocketio.on("document-loaded", (doc) => workspace.attachDocument(doc))
ysocketio.initialize()

ysocketio.nsp.on("connection", (socket) => {
  const identity = socket.handshake.auth?.trinivaIdentity
  if (identity) rememberSocket(socket, identity)
})

terminalNamespace.use(async (socket, next) => {
  try {
    if (socket.handshake.auth?.devEmail && developmentAuthEnabled) {
      socket.handshake.headers["x-triniva-dev-email"] = socket.handshake.auth.devEmail
    }
    const identity = await authenticatedIdentity(socket.handshake.headers, socket.handshake.auth)
    if (!identity?.role) return next(new Error("Unauthorized"))
    socket.data.identity = identity
    next()
  } catch (error) {
    console.error("Terminal socket authentication failed:", error)
    next(new Error("Unauthorized"))
  }
})

const updateTerminalDriver = () => {
  terminalNamespace.to(terminalRoom).emit(
    "terminal:driver",
    terminalDriver ? { email: terminalDriver.email, name: terminalDriver.name } : null,
  )
}

terminal.on("data", (data) => {
  terminalHistory = `${terminalHistory}${data}`.slice(-TERMINAL_HISTORY_LIMIT)
  terminalNamespace.to(terminalRoom).emit("terminal:data", data)
})
terminal.on("exit", (exitCode) => {
  terminalNamespace.to(terminalRoom).emit("terminal:exit", { exitCode })
})

const syncRuntimeFiles = () => {
  if (!terminal.isRunning) return Promise.resolve(true)
  if (runtimeSyncPromise) return runtimeSyncPromise

  const operation = (async () => {
    try {
      await workspace.flushRuntimeSync()
      const runtimeFiles = await terminal.readFiles()
      workspace.syncFromRuntime(runtimeFiles)
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error("Could not sync files created in the shared terminal:", error)
      terminalNamespace.to(terminalRoom).emit("terminal:error", message)
      return false
    }
  })()

  runtimeSyncPromise = operation.finally(() => {
    runtimeSyncPromise = null
  })
  return runtimeSyncPromise
}

const startSharedRuntime = () => {
  if (runtimeStartPromise) return runtimeStartPromise

  const operation = (async () => {
    try {
      await terminal.start()
      await workspace.setRuntimeFileAccess(terminal.writeFile, terminal.deleteFile)
      await workspace.flushRuntimeSync()
      if (!(await syncRuntimeFiles())) {
        throw new Error("Runtime files could not be synchronized. Check the terminal error.")
      }
      if (!runtimeSyncTimer) {
        runtimeSyncTimer = setInterval(() => {
          void syncRuntimeFiles()
        }, 2000)
      }
      terminalNamespace.to(terminalRoom).emit("terminal:status", { running: true })
      terminalNamespace.to(terminalRoom).emit("terminal:preview", {
        port: terminal.previewPort,
        url: process.env.TRINIVA_PREVIEW_URL || `http://localhost:${terminal.previewPort}`,
      })
    } catch (error) {
      workspace.clearRuntimeFileAccess()
      try {
        await terminal.stop()
      } catch (cleanupError) {
        console.error("Could not clean up the failed temporary runtime:", cleanupError)
      }
      terminalNamespace.to(terminalRoom).emit("terminal:status", { running: false })
      throw error
    }
  })()

  runtimeStartPromise = operation.finally(() => {
    runtimeStartPromise = null
  })
  return runtimeStartPromise
}

terminalNamespace.on("connection", (socket) => {
  const identity = socket.data.identity
  rememberSocket(socket, identity)
  socket.join(terminalRoom)
  socket.emit("terminal:history", terminalHistory)
  socket.emit("terminal:status", { running: terminal.isRunning })
  updateTerminalDriver()

  socket.on("terminal:start", async () => {
    try {
      await startSharedRuntime()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      socket.emit("terminal:error", message)
    }
  })

  socket.on("terminal:claim", () => {
    const mayTakeControl =
      identity.role === "owner" ||
      !terminalDriver ||
      Date.now() - terminalDriverLastInputAt > DRIVER_IDLE_MS
    if (!mayTakeControl) {
      socket.emit("terminal:error", "The terminal is being controlled by another teammate.")
      return
    }
    terminalDriver = { socketId: socket.id, email: identity.email, name: identity.name }
    terminalDriverLastInputAt = Date.now()
    updateTerminalDriver()
  })

  socket.on("terminal:release", () => {
    if (terminalDriver?.socketId !== socket.id) return
    terminalDriver = null
    terminalDriverLastInputAt = 0
    updateTerminalDriver()
  })

  socket.on("terminal:input", (data) => {
    if (
      terminalDriver?.socketId !== socket.id ||
      typeof data !== "string" ||
      data.length > 4096 ||
      !terminal.isRunning
    ) {
      return
    }
    terminalDriverLastInputAt = Date.now()
    try {
      terminal.write(data)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      socket.emit("terminal:error", message)
    }
  })

  socket.on("terminal:resize", ({ cols, rows } = {}) => {
    if (
      terminalDriver?.socketId !== socket.id ||
      !Number.isInteger(cols) ||
      !Number.isInteger(rows) ||
      cols < 20 ||
      cols > 300 ||
      rows < 5 ||
      rows > 120
    ) {
      return
    }
    terminal.resize(cols, rows)
  })

  socket.on("terminal:stop", async () => {
    if (identity.role !== "owner") {
      socket.emit("terminal:error", "Only the workspace owner can stop the shared runtime.")
      return
    }
    try {
      if (runtimeStartPromise) await runtimeStartPromise
      await syncRuntimeFiles()
      if (runtimeSyncTimer) {
        clearInterval(runtimeSyncTimer)
        runtimeSyncTimer = null
      }
      workspace.clearRuntimeFileAccess()
      await terminal.stop()
      terminalDriver = null
      terminalDriverLastInputAt = 0
      terminalHistory = ""
      terminalNamespace.to(terminalRoom).emit("terminal:status", { running: false })
      updateTerminalDriver()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      socket.emit("terminal:error", message)
    }
  })
})

app.use((error, _req, res, _next) => {
  console.error("Unhandled request error:", error)
  if (!res.headersSent) res.status(500).json({ error: "An unexpected server error occurred." })
})

const host = process.env.TRINIVA_HOST || "127.0.0.1"
const port = Number(process.env.PORT || 3000)
httpServer.listen(port, host, () => {
  console.log(`Triniva is listening on http://${host}:${port}`)
  console.log(`Preview port is reserved on 127.0.0.1:${terminal.previewPort}`)
  if (developmentAuthEnabled) console.warn("Development identity mode is enabled; do not expose this server.")
})

const shutdown = async () => {
  console.log("Shutting down Triniva...")
  if (runtimeStartPromise) {
    try {
      await runtimeStartPromise
    } catch (error) {
      console.error("Shared runtime startup did not complete before shutdown:", error)
    }
  }
  await syncRuntimeFiles()
  if (runtimeSyncTimer) clearInterval(runtimeSyncTimer)
  workspace.clearRuntimeFileAccess()
  try {
    await terminal.stop()
  } catch (error) {
    console.error("Could not stop the temporary runtime cleanly:", error)
  }
  io.close(() => {
    database.close()
    process.exit(0)
  })
}

process.once("SIGINT", shutdown)
process.once("SIGTERM", shutdown)
