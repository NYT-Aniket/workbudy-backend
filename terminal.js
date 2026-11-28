import { execFile, spawn } from "node:child_process"
import { EventEmitter } from "node:events"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { spawn as spawnPty } from "zigpty"
import { validateWorkspacePath } from "./workspace.js"

const execFileAsync = promisify(execFile)
const BACKEND_DIRECTORY = path.dirname(fileURLToPath(import.meta.url))
const IMAGE_NAME = "triniva-runtime:local"
const CONTAINER_NAME = "triniva-shared-runtime"
const VOLUME_NAME = "triniva-shared-workspace"
const PREVIEW_PORT = Number(process.env.TRINIVA_PREVIEW_PORT || 5174)
const CONTAINER_PREVIEW_PORT = 5173
const FILE_SCAN_SCRIPT = `
const fs = require("node:fs");
const path = require("node:path");
const ignored = new Set(["node_modules", ".git", "dist", "build", ".next", ".nuxt", ".output", ".cache", ".vite", ".turbo", "coverage"]);
const files = {};
let total = 0;
let error = null;
function walk(directory, relative = "") {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (error) return;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory() && ignored.has(entry.name)) continue;
    const child = path.join(directory, entry.name);
    const name = relative ? relative + "/" + entry.name : entry.name;
    if (entry.isDirectory()) {
      walk(child, name);
      continue;
    }
    if (!entry.isFile() || entry.name === ".env" || (/^\\.env\\./i.test(entry.name) && entry.name !== ".env.example")) continue;
    const stat = fs.statSync(child);
    if (stat.size > 5 * 1024 * 1024) {
      error = "Runtime file exceeds the 5 MB limit: " + name;
      return;
    }
    const content = fs.readFileSync(child);
    if (content.includes(0)) continue;
    total += content.length;
    if (total > 25 * 1024 * 1024) {
      error = "Runtime files exceed the 25 MB source-file limit.";
      return;
    }
    files[name] = content.toString("base64");
  }
}
walk("/workspace");
process.stdout.write(JSON.stringify({ files, error }));
`

const runDocker = async (args) => {
  try {
    const { stdout } = await execFileAsync("docker", args, {
      cwd: BACKEND_DIRECTORY,
      windowsHide: true,
      maxBuffer: 40 * 1024 * 1024,
      timeout: 120000,
    })
    return stdout.trim()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Docker command failed: ${message}`)
  }
}

const runDockerWithInput = (args, input) =>
  new Promise((resolve, reject) => {
    const process = spawn("docker", args, {
      cwd: BACKEND_DIRECTORY,
      windowsHide: true,
      stdio: ["pipe", "ignore", "pipe"],
    })
    let stderr = ""

    process.stderr.on("data", (chunk) => {
      stderr += chunk.toString()
      if (stderr.length > 4096) stderr = stderr.slice(-4096)
    })
    process.once("error", reject)
    process.once("close", (code) => {
      if (code === 0) {
        resolve()
      } else {
        reject(new Error(`Docker file operation failed: ${stderr.trim() || `exit ${code}`}`))
      }
    })
    process.stdin.end(input)
  })

export function createTerminalManager() {
  const events = new EventEmitter()
  let pty = null
  let containerReady = false
  let containerPromise = null

  async function ensureImage() {
    try {
      await runDocker(["image", "inspect", IMAGE_NAME])
    } catch {
      await runDocker([
        "build",
        "--tag",
        IMAGE_NAME,
        "--file",
        path.join(BACKEND_DIRECTORY, "container", "Dockerfile"),
        BACKEND_DIRECTORY,
      ])
    }
  }

  async function removeExistingRuntime() {
    try {
      await runDocker(["rm", "--force", CONTAINER_NAME])
    } catch (error) {
      if (!String(error).includes("No such container")) throw error
    }

    try {
      await runDocker(["volume", "rm", VOLUME_NAME])
    } catch (error) {
      if (!String(error).includes("no such volume")) throw error
    }
  }

  async function ensureContainer() {
    if (containerReady) return
    if (containerPromise) return containerPromise

    containerPromise = (async () => {
      await ensureImage()
      await removeExistingRuntime()
      await runDocker(["volume", "create", VOLUME_NAME])
      await runDocker([
        "run",
        "--detach",
        "--name",
        CONTAINER_NAME,
        "--cpus=1",
        "--memory=1g",
        "--pids-limit=256",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--publish",
        `127.0.0.1:${PREVIEW_PORT}:${CONTAINER_PREVIEW_PORT}`,
        "--mount",
        `type=volume,source=${VOLUME_NAME},target=/workspace`,
        "--workdir=/workspace",
        IMAGE_NAME,
      ])
      containerReady = true
    })()

    try {
      await containerPromise
    } finally {
      containerPromise = null
    }
  }

  function startShell() {
    if (pty && pty.exitCode === null) return

    const shell = spawnPty(
      "docker",
      ["exec", "-it", CONTAINER_NAME, "bash"],
      { cols: 100, rows: 30, name: "xterm-256color" },
    )
    pty = shell
    shell.onData((data) => events.emit("data", String(data)))
    shell.onExit(({ exitCode }) => {
      if (pty === shell) pty = null
      events.emit("exit", exitCode)
    })
  }

  async function start() {
    await ensureContainer()
    startShell()
  }

  function writeFile(fileName, content) {
    if (!containerReady) throw new Error("The shared runtime is not running.")
    if (!validateWorkspacePath(fileName)) throw new Error("Invalid workspace path.")

    return runDockerWithInput(
      [
        "exec",
        "-i",
        CONTAINER_NAME,
        "sh",
        "-c",
        'mkdir -p "/workspace/$(dirname -- "$1")" && cat > "/workspace/$1"',
        "triniva",
        fileName,
      ],
      content,
    )
  }

  function deleteFile(fileName) {
    if (!containerReady) throw new Error("The shared runtime is not running.")
    if (!validateWorkspacePath(fileName)) throw new Error("Invalid workspace path.")

    return runDocker([
      "exec",
      CONTAINER_NAME,
      "sh",
      "-c",
      'rm -f -- "/workspace/$1"',
      "triniva",
      fileName,
    ])
  }

  async function readFiles() {
    if (!containerReady) throw new Error("The shared runtime is not running.")
    const output = await runDocker([
      "exec",
      CONTAINER_NAME,
      "node",
      "-e",
      FILE_SCAN_SCRIPT,
    ])
    const result = JSON.parse(output)
    if (result.error) throw new Error(result.error)

    return Object.fromEntries(
      Object.entries(result.files).map(([name, content]) => [
        name,
        Buffer.from(content, "base64").toString("utf8"),
      ]),
    )
  }

  function write(data) {
    if (!pty || pty.exitCode !== null) throw new Error("The shared terminal is not running.")
    pty.write(data)
  }

  function resize(cols, rows) {
    if (!pty || pty.exitCode !== null) return
    pty.resize(cols, rows)
  }

  async function stop() {
    if (pty) {
      pty.kill("SIGTERM")
      pty = null
    }
    if (!containerReady) return

    try {
      await runDocker(["rm", "--force", CONTAINER_NAME])
    } finally {
      containerReady = false
      try {
        await runDocker(["volume", "rm", VOLUME_NAME])
      } catch (error) {
        console.error("Could not remove the temporary Triniva volume:", error)
      }
    }
  }

  return {
    deleteFile,
    get isRunning() {
      return containerReady
    },
    on: events.on.bind(events),
    previewPort: PREVIEW_PORT,
    readFiles,
    resize,
    start,
    stop,
    write,
    writeFile,
  }
}
