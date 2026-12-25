import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { IGNORED_DIRECTORIES } from "./file-inventory.js";
import { readGit } from "./runtime.js";

function gitInputs(root: string): string[] {
  const paths = readGit(root, ["rev-parse", "--path-format=absolute", "--git-path", "HEAD", "--git-path", "index", "--git-common-dir"]);
  if (!paths.ok) throw new Error("GIT_PATHS_UNAVAILABLE");
  const [head, index, common] = paths.value.trimEnd().split(/\r?\n/);
  if (!head || !index || !common) throw new Error("GIT_PATHS_UNAVAILABLE");
  const files = [head, index, path.join(common, "packed-refs")];
  const ref = fs.readFileSync(head, "utf8").trim().match(/^ref: (refs\/heads\/.+)$/)?.[1];
  if (ref) {
    let file = path.join(common, ref);
    while (!fs.existsSync(path.dirname(file))) file = path.dirname(file);
    files.push(file);
  }
  return files;
}

export function startVerificationMonitor(rootDir: string) {
  const root = path.resolve(rootDir);
  const state = new Int32Array(new SharedArrayBuffer(4 * Int32Array.BYTES_PER_ELEMENT));
  const worker = new Worker(new URL("./verification-watch.mjs", import.meta.url), {
    execArgv: [], workerData: { root, state, ignored: IGNORED_DIRECTORIES, gitFiles: gitInputs(root) }
  });
  worker.on("error", () => Atomics.store(state, 3, 1));
  worker.unref();
  Atomics.wait(state, 0, 0, 10_000);
  if (Atomics.load(state, 0) !== 1 || Atomics.load(state, 3)) {
    void worker.terminate();
    throw new Error("VERIFICATION_MONITOR_UNAVAILABLE");
  }
  return function finish() {
    try {
      worker.postMessage("finish");
      Atomics.wait(state, 0, 1, 5_000);
      return {
        reliable: Atomics.load(state, 0) === 2 && !Atomics.load(state, 3),
        sourceChanged: !!Atomics.load(state, 1),
        gitChanged: !!Atomics.load(state, 2)
      };
    } finally {
      void worker.terminate();
    }
  };
}
