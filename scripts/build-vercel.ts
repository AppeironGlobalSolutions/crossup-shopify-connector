/**
 * Arma la salida de Vercel (Build Output API v3): dos funciones y sus crons,
 * como pide la documentación del conector custom.
 *
 * - `api/cron/sync`, cada hora: el camino incremental (productos que
 *   cambiaron y órdenes), por `observe`.
 * - `api/cron/snapshot`, una vez por día: el catálogo entero, que da de baja
 *   lo que se borró sin avisar.
 *
 * Cada función va en un solo archivo, empaquetado con `Bun.build`: el código
 * usa imports sin extensión (moduleResolution «Bundler») y Node no los
 * resolvería sueltos.
 */
import { mkdir, rm, writeFile } from "node:fs/promises";

const output = ".vercel/output";

const FUNCTIONS = [
  { name: "sync", entry: "src/vercel/sync.ts", schedule: "17 * * * *" },
  // 06:47 UTC son las 03:47 en la Argentina.
  { name: "snapshot", entry: "src/vercel/snapshot.ts", schedule: "47 6 * * *" },
] as const;

await rm(output, { recursive: true, force: true });

for (const fn of FUNCTIONS) {
  const dir = `${output}/functions/api/cron/${fn.name}.func`;
  await mkdir(dir, { recursive: true });
  const result = await Bun.build({
    entrypoints: [fn.entry],
    target: "node",
    format: "esm",
    outdir: dir,
    naming: "index.mjs",
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    process.exit(1);
  }
  await writeFile(
    `${dir}/.vc-config.json`,
    `${JSON.stringify(
      { runtime: "nodejs22.x", handler: "index.mjs", launcherType: "Nodejs", shouldAddHelpers: true, maxDuration: 300 },
      null,
      2,
    )}\n`,
  );
}

await writeFile(
  `${output}/config.json`,
  `${JSON.stringify(
    {
      version: 3,
      crons: FUNCTIONS.map((fn) => ({ path: `/api/cron/${fn.name}`, schedule: fn.schedule })),
    },
    null,
    2,
  )}\n`,
);
for (const fn of FUNCTIONS) console.log(`listo: /api/cron/${fn.name} (${fn.schedule})`);
