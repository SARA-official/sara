// Make the Fastify plugin augmentations used across route modules part of every
// bounded source program, including diagnostic shards that do not root
// server.ts.
import '@fastify/multipart'
import '@fastify/rate-limit'
import '@fastify/swagger'
