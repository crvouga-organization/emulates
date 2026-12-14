#!/usr/bin/env node
/// <reference types="node" />
import { runCli, serveCommand } from "@crvouga/emulates-adapter-node"
import { serveTarget } from "./server.js"

const code = await runCli(
  {
    bin: "emulates-llamacloud",
    description: "stateful LlamaCloud (pipelines, documents, retrieval) mock",
    commands: { serve: serveCommand(serveTarget) },
  },
  process.argv.slice(2),
)
if (code !== 0) process.exitCode = code
