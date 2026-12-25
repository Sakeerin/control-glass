import fs from "node:fs";
import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";

const { root, ignored, gitFiles, state } = workerData;
const watchers = [];
const fail = () => Atomics.store(state, 3, 1);
function signal(phase) {
  Atomics.store(state, 0, phase);
  Atomics.notify(state, 0);
}

function observe(directory, handle) {
  const watcher = fs.watch(directory, (event, name) => {
    if (!name) fail();
    else handle(event, name);
  });
  watcher.on("error", fail);
  watchers.push(watcher);
}

function watchSources(directory) {
  observe(directory, (event, name) => {
    if (ignored.has(name)) {
      if (event === "rename" && directory === root && name === ".control-glass") Atomics.store(state, 1, 1);
      return;
    }
    Atomics.store(state, 1, 1);
  });
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && !ignored.has(entry.name)) watchSources(path.join(directory, entry.name));
  }
}

function watchFile(file, slot) {
  const directory = path.dirname(file);
  observe(directory, (event, name) => {
    if (path.relative(file, path.join(directory, name)) === "") Atomics.store(state, slot, 1);
  });
}

try {
  for (const file of gitFiles) watchFile(file, 2);
  const lock = path.join(root, ".control-glass", "tdd-lock.json");
  if (fs.existsSync(path.dirname(lock))) watchFile(lock, 1);
  watchSources(root);
  parentPort.once("message", () => {
    setTimeout(() => {
      for (const watcher of watchers) watcher.close();
      signal(2);
    }, 25);
  });
} catch {
  fail();
} finally {
  signal(1);
}
