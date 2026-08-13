#!/usr/bin/env node
import { readFile } from "node:fs/promises";

import { createWorklogService, WorklogError } from "./service.js";

function option(args, name) {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

async function readInput(inputPath) {
  if (!inputPath) throw new WorklogError("INVALID_REQUEST", "该命令需要 --input <file|->");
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
  } else if (command === "daily-prepare") {
    result = await service.prepareDaily(await readInput(option(args, "--input")));
  } else if (command === "daily-save-batch") {
    result = await service.saveDailyBatch(await readInput(option(args, "--input")));
  } else if (command === "daily-finalize") {
    result = await service.finalizeDaily(await readInput(option(args, "--input")));
  } else if (command === "daily-list-versions") {
    result = await service.listDailyVersions(await readInput(option(args, "--input")));
  } else if (command === "daily-edit") {
    result = await service.editDaily(await readInput(option(args, "--input")));
  } else if (command === "daily-confirm") {
    result = await service.confirmDaily(await readInput(option(args, "--input")));
  } else if (command === "daily-handle-external") {
    result = await service.handleExternalDaily(await readInput(option(args, "--input")));
  } else if (command === "weekly-prepare") {
    result = await service.prepareWeekly(await readInput(option(args, "--input")));
  } else if (command === "weekly-finalize") {
    result = await service.finalizeWeekly(await readInput(option(args, "--input")));
  } else if (command === "weekly-list-versions") {
    result = await service.listWeeklyVersions(await readInput(option(args, "--input")));
  } else if (command === "weekly-edit") {
    result = await service.editWeekly(await readInput(option(args, "--input")));
  } else if (command === "weekly-submit") {
    result = await service.submitWeekly(await readInput(option(args, "--input")));
  } else if (command === "weekly-handle-external") {
    result = await service.handleExternalWeekly(await readInput(option(args, "--input")));
  } else if (command === "snapshots-clean") {
    result = await service.cleanSnapshots(await readInput(option(args, "--input")));
  } else if (command === "library-diagnose") {
    result = await service.diagnoseLibrary(await readInput(option(args, "--input")));
  } else if (command === "library-export") {
    result = await service.exportLibrary(await readInput(option(args, "--input")));
  } else {
    throw new WorklogError(
      "INVALID_COMMAND",
      "用法：worklog initialize [--workspace PATH] [--library PATH] | worklog <include|daily-prepare|daily-save-batch|daily-finalize|daily-list-versions|daily-edit|daily-confirm|daily-handle-external|weekly-prepare|weekly-finalize|weekly-list-versions|weekly-edit|weekly-submit|weekly-handle-external|snapshots-clean|library-diagnose|library-export> --input <FILE|->"
    );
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
