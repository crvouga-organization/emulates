#!/usr/bin/env node
/// <reference types="node" />
import { runCli, serveCommand } from "@crvouga/emulates-adapter-node"
import { serveTarget } from "./server.js"

const code = await runCli(
  {
    bin: "emulates-aha",
    description: "stateful AHA at-home phlebotomy partner API mock",
    commands: { serve: serveCommand(serveTarget) },
  },
  process.argv.slice(2),
)
if (code !== 0) process.exitCode = code
