#!/usr/bin/env node
import { runCli } from './cli-setup'

runCli().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
