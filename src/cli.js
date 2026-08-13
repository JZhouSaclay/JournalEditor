#!/usr/bin/env node
import { readFile } from "node:fs/promises";

import { createWorklogService, WorklogError } from "./service.js";

function option(args, name) {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

async function readInput(inputPath) {
  if (!inputPath) throw new WorklogError("INVALID_REQUEST", "include 需要 --input <file|->");
  if (inputPath === "-") {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }
  return JSON.parse(await readFile(inputPath, "utf8"));
}

async function main() {
  const [, , command, ...args] = process.argv;
  const service = createWorklogService();
  let result;
  if (command === "initialize") {
    result = await service.initializeWorkspace({
      workspacePath: option(args, "--workspace") ?? process.cwd(),
      libraryPath: option(args, "--library")
    });
  } else if (command === "include") {
    result = await service.includeSession(await readInput(option(args, "--input")));
  } else {
    throw new WorklogError("INVALID_COMMAND", "用法：worklog initialize [--workspace PATH] [--library PATH] | worklog include --input <FILE|->");
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

try {
  await main();
} catch (error) {
  const payload = error instanceof WorklogError
    ? { code: error.code, message: error.message, details: error.details }
    : { code: "INTERNAL_ERROR", message: error.message };
  process.stderr.write(`${JSON.stringify(payload)}\n`);
  process.exitCode = 1;
}
