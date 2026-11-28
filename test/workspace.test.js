import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import * as Y from "yjs"
import { createWorkspaceManager, validateWorkspacePath } from "../workspace.js"

test("workspace paths stay relative and reject secret files", () => {
  assert.equal(validateWorkspacePath("src/App.tsx"), true)
  assert.equal(validateWorkspacePath(".env.example"), true)
  assert.equal(validateWorkspacePath("../outside.js"), false)
  assert.equal(validateWorkspacePath("src/../../outside.js"), false)
  assert.equal(validateWorkspacePath("C:/outside.js"), false)
  assert.equal(validateWorkspacePath("src/.env"), false)
  assert.equal(validateWorkspacePath("CON.txt"), false)
})

test("source files are saved on the server only after an explicit snapshot", async (context) => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "triniva-workspace-test-"))
  context.after(() => fs.rmSync(dataDirectory, { recursive: true, force: true }))

  const manager = createWorkspaceManager(dataDirectory)
  const doc = new Y.Doc()
  manager.attachDocument(doc)
  assert.equal(manager.getSnapshotStatus().savedOnServer, false)

  const runtimeFiles = new Map()
  await manager.setRuntimeFileAccess(
    async (name, content) => runtimeFiles.set(name, content),
    async (name) => runtimeFiles.delete(name),
  )
  await manager.flushRuntimeSync()
  assert.equal(runtimeFiles.has("main.js"), true)

  runtimeFiles.delete("main.js")
  runtimeFiles.set("package.json", '{"scripts":{"dev":"vite"}}')
  runtimeFiles.set("src/main.ts", "export const app = true")
  manager.syncFromRuntime(Object.fromEntries(runtimeFiles))
  await manager.flushRuntimeSync()
  assert.equal(Array.from(doc.getMap("workspace-files").values()).includes("main.js"), false)
  assert.equal(runtimeFiles.get("src/main.ts"), "export const app = true")

  const saved = manager.saveSnapshot()
  assert.equal(saved.fileCount, 2)
  assert.equal(manager.getSnapshotStatus().savedOnServer, true)

  const restored = new Y.Doc()
  createWorkspaceManager(dataDirectory).attachDocument(restored)
  const restoredFiles = restored.getMap("workspace-files")
  const restoredMainId = Array.from(restoredFiles.entries()).find(
    ([, name]) => name === "src/main.ts",
  )?.[0]
  assert.ok(restoredMainId)
  assert.equal(restored.getText(`workspace-file:${restoredMainId}`).toString(), "export const app = true")
})
