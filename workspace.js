import fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
import * as Y from "yjs"

export const WORKSPACE_ID = "triniva-workspace"
const MAX_SNAPSHOT_BYTES = 25 * 1024 * 1024
const MAX_FILE_BYTES = 5 * 1024 * 1024
const MAX_TOTAL_FILE_BYTES = 25 * 1024 * 1024
const MAX_FILE_PATH_LENGTH = 240

export function validateWorkspacePath(filePath) {
  if (
    typeof filePath !== "string" ||
    filePath.length === 0 ||
    filePath.length > MAX_FILE_PATH_LENGTH ||
    filePath.startsWith("/") ||
    filePath.includes("\\") ||
    /[\0:*?"<>|]/.test(filePath)
  ) {
    return false
  }

  const segments = filePath.split("/")
  const validSegments = segments.every((segment) => {
    if (
      !segment ||
      segment === "." ||
      segment === ".." ||
      segment.endsWith(".") ||
      segment.endsWith(" ")
    ) {
      return false
    }

    const deviceName = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i
    return !deviceName.test(segment)
  })
  if (!validSegments) return false

  const fileName = segments[segments.length - 1].toLowerCase()
  return fileName !== ".env" && (!fileName.startsWith(".env.") || fileName === ".env.example")
}

export function createWorkspaceManager(dataDirectory) {
  fs.mkdirSync(dataDirectory, { recursive: true })
  const statePath = path.join(dataDirectory, "workspace-state.bin")
  let workspaceDoc = null
  let runtimeFileWriter = null
  let runtimeFileDeleter = null
  let syncTimer = null
  let syncQueue = Promise.resolve()
  let lastRuntimeFiles = new Map()
  let lastSyncError = null
  let applyingRuntimeChanges = false

  const collectFiles = () => {
    if (!workspaceDoc) return []

    const filesMap = workspaceDoc.getMap("workspace-files")
    const files = []
    const seenNames = new Set()
    let totalBytes = 0

    for (const [id, fileName] of filesMap.entries()) {
      if (typeof id !== "string" || !/^[\w-]{1,80}$/.test(id)) {
        throw new Error("Workspace contains an invalid file identifier.")
      }
      if (!validateWorkspacePath(fileName)) {
        throw new Error(`Workspace contains an invalid file path: ${String(fileName)}`)
      }

      const normalizedName = fileName.toLowerCase()
      if (seenNames.has(normalizedName)) {
        throw new Error(`Workspace contains duplicate file paths: ${fileName}`)
      }
      seenNames.add(normalizedName)

      const content = workspaceDoc.getText(`workspace-file:${id}`).toString()
      const contentBytes = Buffer.byteLength(content, "utf8")
      if (contentBytes > MAX_FILE_BYTES) {
        throw new Error(`File exceeds the ${MAX_FILE_BYTES / 1024 / 1024} MB limit: ${fileName}`)
      }
      totalBytes += contentBytes
      if (totalBytes > MAX_TOTAL_FILE_BYTES) {
        throw new Error("Workspace exceeds the 25 MB source-file limit.")
      }
      files.push({ id, name: fileName, content })
    }

    return files
  }

  async function syncIntoRuntime() {
    if (!runtimeFileWriter || !runtimeFileDeleter) return

    const files = collectFiles()
    const currentFiles = new Map(files.map((file) => [file.name, file.content]))
    for (const [previousName] of lastRuntimeFiles) {
      if (!currentFiles.has(previousName)) await runtimeFileDeleter(previousName)
    }

    for (const file of files) {
      if (lastRuntimeFiles.get(file.name) !== file.content) {
        await runtimeFileWriter(file.name, file.content)
      }
    }

    lastRuntimeFiles = currentFiles
    lastSyncError = null
  }

  function scheduleRuntimeSync() {
    if (!runtimeFileWriter || applyingRuntimeChanges) return
    if (syncTimer) clearTimeout(syncTimer)
    syncTimer = setTimeout(() => {
      syncTimer = null
      syncQueue = syncQueue
        .then(syncIntoRuntime)
        .catch((error) => {
          lastSyncError = error instanceof Error ? error.message : String(error)
          console.error("Could not sync collaborative files to the temporary runtime:", error)
        })
    }, 200)
  }

  function attachDocument(doc) {
    workspaceDoc = doc
    if (fs.existsSync(statePath)) {
      const savedState = fs.readFileSync(statePath)
      if (savedState.length > MAX_SNAPSHOT_BYTES) {
        throw new Error("Saved workspace snapshot exceeds the 25 MB limit.")
      }
      Y.applyUpdate(doc, new Uint8Array(savedState))
    }

    const filesMap = doc.getMap("workspace-files")
    if (filesMap.size === 0) {
      filesMap.set("main", "main.js")
      doc.getText("workspace-file:main")
    }

    doc.on("update", scheduleRuntimeSync)
  }

  function setRuntimeFileAccess(writer, deleter) {
    runtimeFileWriter = writer
    runtimeFileDeleter = deleter
    lastRuntimeFiles = new Map()
    syncQueue = syncQueue.then(syncIntoRuntime)
    return syncQueue
  }

  function syncFromRuntime(runtimeFiles) {
    if (!workspaceDoc || !runtimeFiles || typeof runtimeFiles !== "object") return

    const filesMap = workspaceDoc.getMap("workspace-files")
    const currentEntries = Array.from(filesMap.entries())
    const currentByName = new Map(currentEntries.map(([id, name]) => [name, id]))
    const nextFiles = new Map()
    const seenNames = new Set()
    let totalBytes = 0

    for (const [fileName, content] of Object.entries(runtimeFiles)) {
      if (!validateWorkspacePath(fileName) || typeof content !== "string") {
        throw new Error("The runtime returned an invalid workspace file.")
      }

      const normalizedName = fileName.toLowerCase()
      if (seenNames.has(normalizedName)) {
        throw new Error(`The runtime returned duplicate file paths: ${fileName}`)
      }
      seenNames.add(normalizedName)

      const contentBytes = Buffer.byteLength(content, "utf8")
      if (contentBytes > MAX_FILE_BYTES) {
        throw new Error(`Runtime file exceeds the 5 MB limit: ${fileName}`)
      }
      totalBytes += contentBytes
      if (totalBytes > MAX_TOTAL_FILE_BYTES) {
        throw new Error("Runtime files exceed the 25 MB source-file limit.")
      }
      nextFiles.set(fileName, content)
    }

    applyingRuntimeChanges = true
    try {
      workspaceDoc.transact(() => {
        for (const [id, fileName] of currentEntries) {
          if (!nextFiles.has(fileName)) filesMap.delete(id)
        }

        for (const [fileName, content] of nextFiles) {
          let id = currentByName.get(fileName)
          if (!id) {
            id = randomUUID()
            filesMap.set(id, fileName)
          }

          const text = workspaceDoc.getText(`workspace-file:${id}`)
          const currentContent = text.toString()
          if (currentContent !== content) {
            if (text.length > 0) text.delete(0, text.length)
            if (content.length > 0) text.insert(0, content)
          }
        }
      })
      lastRuntimeFiles = nextFiles
      lastSyncError = null
    } finally {
      applyingRuntimeChanges = false
    }
  }

  function clearRuntimeFileAccess() {
    runtimeFileWriter = null
    runtimeFileDeleter = null
    lastRuntimeFiles = new Map()
    if (syncTimer) {
      clearTimeout(syncTimer)
      syncTimer = null
    }
  }

  async function flushRuntimeSync() {
    if (syncTimer) {
      clearTimeout(syncTimer)
      syncTimer = null
    }
    syncQueue = syncQueue.then(syncIntoRuntime)
    await syncQueue
    if (lastSyncError) throw new Error(lastSyncError)
  }

  function saveSnapshot() {
    if (!workspaceDoc) throw new Error("The shared workspace is not loaded yet.")

    const files = collectFiles()
    if (files.length === 0) throw new Error("There are no files to save.")

    const snapshot = Buffer.from(Y.encodeStateAsUpdate(workspaceDoc))
    if (snapshot.length > MAX_SNAPSHOT_BYTES) {
      throw new Error("Workspace snapshot exceeds the 25 MB limit.")
    }

    const temporaryPath = `${statePath}.${process.pid}.tmp`
    fs.writeFileSync(temporaryPath, snapshot, { mode: 0o600 })
    fs.renameSync(temporaryPath, statePath)
    return { savedAt: new Date().toISOString(), fileCount: files.length }
  }

  function getSnapshotStatus() {
    if (!fs.existsSync(statePath)) return { savedOnServer: false, savedAt: null }
    return {
      savedOnServer: true,
      savedAt: fs.statSync(statePath).mtime.toISOString(),
    }
  }

  function getRuntimeSyncError() {
    return lastSyncError
  }

  return {
    attachDocument,
    clearRuntimeFileAccess,
    flushRuntimeSync,
    getRuntimeSyncError,
    getSnapshotStatus,
    saveSnapshot,
    syncFromRuntime,
    setRuntimeFileAccess,
  }
}
