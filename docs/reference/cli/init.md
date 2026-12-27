# portler init

Write a `portler.yml` for the project in the current directory.

```bash
portler init
```

## Behavior

- Reads the `package.json` in the current folder and writes a service for the app it finds. When there is none with a `dev` or `start` script, it belongs to a workspace, or its script only starts other folders (`turbo dev`, `concurrently`, `--prefix`), `init` looks in the folders below and in `apps/` and `packages/`, and writes one service per app.
- Prints what it found, the app folders it left out, and what you still have to check. It runs and installs nothing.
- Finds no app: it writes the sample config, a Postgres container, a backend and a frontend wired together with references.
- Refuses to overwrite: if `portler.yml` or `portler.yaml` already exists, also as a link, it errors instead.
- Refuses in a folder whose `.portler` is, or would hold, Portler's global folder, such as the home folder.

## What it recognizes

| Found in `package.json` | Written |
| --- | --- |
| A `dev` script that starts `next`, `nuxt` or `react-scripts` | `npm run dev`; they read `PORT` |
| A `dev` script that starts `vite`, `astro` or `react-router` | `npm run dev -- --port $PORT` (with `--strictPort` for Vite), because these do not read `PORT` |
| Another `dev` or `start` script | That script. The app must listen on the port in `PORT`. In a subfolder, only an app with a server package (Express, Fastify, Hono, Koa, NestJS, Elysia) counts, so libraries stay out |
| `pg`, `postgres` or `@prisma/adapter-pg` | The [`postgres` preset](/guide/databases) and `DATABASE_URL` |
| `mysql` or `mysql2` | The `mysql` preset and `DATABASE_URL` |
| `redis`, `ioredis` or `bullmq` | The `redis` preset and `REDIS_URL` |
| `packageManager`, or a lockfile | npm, pnpm, Yarn or Bun commands, and an install step that runs while `node_modules` is missing |
| A `start` script next to `dev` | `prod:` with `start` as the command. Every `up --prod` installs first (`npm ci`, or the same for pnpm and Bun, when there is a lockfile) and runs the `build` script if there is one |

`DATABASE_URL` and `REDIS_URL` in `portler.yml` win over the ones in your `.env`. Remove them if the app should keep using a database of its own.

See [Getting started](/guide/getting-started) for the generated file and how to adapt it.
