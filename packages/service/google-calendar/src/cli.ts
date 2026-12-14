#!/usr/bin/env node
/// <reference types="node" />
import { runCli, serveCommand } from "@crvouga/emulates-adapter-node"
import { serveTarget } from "./server.js"

const code = await runCli(
  {
    bin: "emulates-google-calendar",
    description: "stateful Google Calendar v3 + OAuth mock",
    commands: { serve: serveCommand(serveTarget) },
  },
  process.argv.slice(2),
)
if (code !== 0) process.exitCode = code
