/**
 * Arma la salida de Vercel (Build Output API v3): dos crons, como pide la
 * documentación del conector custom, la carga inicial y el receptor de webhooks.
 *
 * - `api/cron/sync`, cada hora: el camino incremental (productos que
 *   cambiaron y órdenes), por `observe`.
 * - `api/cron/snapshot`, una vez por día: el catálogo entero, que da de baja
 *   lo que se borró sin avisar.
 * - `api/setup`, sin cron: la carga inicial, una vez después de desplegar
 *   (`POST` con el `Bearer` de CRON_SECRET).
 * - `api/webhooks/shopify`, sin cron: los avisos de Shopify, si los prendés.
 *   Va sin los helpers de Vercel: la firma se calcula sobre el cuerpo crudo y
 *   nadie tiene que leerlo antes.
 * - `api/crossup/offers`, sin cron: los avisos de descuento de CrossUp, si los
 *   prendés. También sin helpers, por la misma razón.
 *
 * Cada función va en un solo archivo, empaquetado con `Bun.build`: el código
 * usa imports sin extensión (moduleResolution «Bundler») y Node no los
 * resolvería sueltos.
 */
import { mkdir, rm, writeFile } from "node:fs/promises";

const output = ".vercel/output";

interface VercelFunction {
  route: string;
  entry: string;
  schedule?: string;
  helpers: boolean;
  maxDuration: number;
}

const FUNCTIONS: VercelFunction[] = [
  {
    route: "api/cron/sync",
    entry: "src/vercel/sync.ts",
    schedule: "17 * * * *",
    helpers: true,
    maxDuration: 300,
  },
  // 06:47 UTC son las 03:47 en la Argentina.
  {
    route: "api/cron/snapshot",
    entry: "src/vercel/snapshot.ts",
    schedule: "47 6 * * *",
    helpers: true,
    maxDuration: 300,
  },
  {
    route: "api/setup",
    entry: "src/vercel/setup.ts",
    helpers: true,
    maxDuration: 300,
  },
  {
    route: "api/webhooks/shopify",
    entry: "src/vercel/webhook.ts",
    helpers: false,
    maxDuration: 60,
  },
  // Los avisos de descuento de CrossUp: la firma va sobre el cuerpo crudo.
  {
    route: "api/crossup/offers",
    entry: "src/vercel/offers.ts",
    helpers: false,
    maxDuration: 30,
  },
];

await rm(output, { recursive: true, force: true });

for (const fn of FUNCTIONS) {
  const dir = `${output}/functions/${fn.route}.func`;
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
      {
        runtime: "nodejs22.x",
        handler: "index.mjs",
        launcherType: "Nodejs",
        shouldAddHelpers: fn.helpers,
        maxDuration: fn.maxDuration,
      },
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
      crons: FUNCTIONS.filter((fn) => fn.schedule).map((fn) => ({
        path: `/${fn.route}`,
        schedule: fn.schedule,
      })),
    },
    null,
    2,
  )}\n`,
);
for (const fn of FUNCTIONS)
  console.log(`listo: /${fn.route}${fn.schedule ? ` (${fn.schedule})` : ""}`);
