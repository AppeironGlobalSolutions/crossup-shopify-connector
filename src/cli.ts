import { changes } from "./commands/changes";
import { initial, parseParts } from "./commands/initial";
import { inspect } from "./commands/inspect";
import { offers } from "./commands/offers";
import { orders } from "./commands/orders";
import { snapshot } from "./commands/snapshot";
import { webhooks } from "./commands/webhooks";
import { buildDeps } from "./deps-factory";

const USAGE = `crossup-shopify-connector — tu tienda Shopify → CrossUp

  bun run src/cli.ts inspect                    token, tienda y totales (sólo lectura)
  bun run src/cli.ts initial [--since=AAAA-MM-DD] [--parts=catalog,orders,webhooks] [--send]
                                                la carga inicial: catálogo entero, órdenes del
                                                último año y, con webhooks, los avisos
  bun run src/cli.ts snapshot [--out=dir] [--send]
  bun run src/cli.ts orders [--since=AAAA-MM-DD] [--by=updated] [--send]
  bun run src/cli.ts changes --since=AAAA-MM-DDTHH:MM:SSZ [--send]
                                                productos que cambiaron desde esa hora (UTC)
  bun run src/cli.ts webhooks [--url=https://…] [--apply | --remove]
                                                los avisos de Shopify: en seco muestra el plan
  bun run src/cli.ts offers [--apply]           los descuentos de CrossUp: en seco muestra el
                                                estado; con --apply registra y repone

Sin --send no se manda nada a SalesPilot; sin --apply no se toca nada en Shopify.`;

function parseFlags(args: string[]): Record<string, string | true> {
  const flags: Record<string, string | true> = {};
  for (const arg of args) {
    const match = /^--([a-z-]+)(?:=(.*))?$/.exec(arg);
    if (!match?.[1]) throw new Error(`Argumento desconocido: ${arg}`);
    flags[match[1]] = match[2] ?? true;
  }
  return flags;
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === "help" || command === "--help") {
    console.log(USAGE);
    return;
  }
  const flags = parseFlags(rest);
  const deps = await buildDeps({
    log: (line) => console.log(line),
    progress: (message) => process.stderr.write(`\r${message}   `),
  });
  const send = flags.send === true;
  switch (command) {
    case "inspect":
      await inspect(deps);
      break;
    case "initial":
      await initial(deps, {
        send,
        since: typeof flags.since === "string" ? flags.since : undefined,
        parts: parseParts(typeof flags.parts === "string" ? flags.parts : undefined),
      });
      break;
    case "snapshot":
      await snapshot(deps, { send, out: typeof flags.out === "string" ? flags.out : undefined });
      break;
    case "orders":
      await orders(deps, {
        send,
        since: typeof flags.since === "string" ? flags.since : undefined,
        by: flags.by === "updated" ? "updated" : "created",
      });
      break;
    case "changes":
      if (typeof flags.since !== "string") {
        throw new Error("changes necesita --since=AAAA-MM-DDTHH:MM:SSZ (UTC).");
      }
      await changes(deps, { send, since: flags.since });
      break;
    case "webhooks":
      await webhooks(deps, {
        apply: flags.apply === true,
        remove: flags.remove === true,
        url: typeof flags.url === "string" ? flags.url : undefined,
      });
      break;
    case "offers":
      await offers(deps, { apply: flags.apply === true });
      break;
    default:
      throw new Error(`Comando desconocido: ${command}\n\n${USAGE}`);
  }
  process.stderr.write("\n");
}

main().catch((error: unknown) => {
  process.stderr.write("\n");
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
