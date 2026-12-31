#!/usr/bin/env node
'use strict'

process.stderr.write(
  'run-hats-migration.js is archive-only and cannot execute SQL. ' +
    'Hats schema history is retained here for provenance; use the governed Schema V1 lifecycle.\n'
)
process.exitCode = 78
