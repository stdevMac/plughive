// src/cli/dashboard.ts
//
//   plughive dashboard [--print] [--home DIR]
//
// Opens (or prints) the dashboard sign-in link: the daemon URL with the admin
// token in the fragment (#token=...), which no server log or Referer sees.
import { resolve } from "node:path";
import { dashboardUrl, loadOrCreateAdminToken } from "../lib/admin-token.js";
import { daemonTarget, daemonUp } from "./api.js";
import { CliError, type CliIo, EXIT_OK, parse, parsePort } from "./args.js";
import { openInBrowser } from "./open.js";

export const DASHBOARD_HELP = `Usage: plughive dashboard [options]

Open the dashboard of the local daemon, signed in.

Options:
  --print       print the sign-in link instead of opening a browser
  --port N      port of the daemon (PLUGHIVE_PORT, default 7777)
  --home DIR    data directory of the daemon (PLUGHIVE_HOME)
  -h, --help    show this help

The link carries the admin token. Treat it like a password: anyone who has
it can administer the daemon.`;

export async function runDashboard(argv: string[], io: CliIo): Promise<number> {
  const { values } = parse("dashboard", argv, {
    print: { type: "boolean" },
    port: { type: "string" },
    home: { type: "string" },
    help: { type: "boolean", short: "h" },
  });
  if (values.help) {
    io.out(DASHBOARD_HELP);
    return EXIT_OK;
  }
  const env = { ...io.env };
  if (values.port !== undefined) env.PLUGHIVE_PORT = String(parsePort(values.port));
  if (values.home !== undefined) {
    if (!values.home.trim()) throw new CliError("--home must not be empty", 2);
    env.PLUGHIVE_HOME = resolve(values.home);
    env.PLUGHIVE_ROOT = env.PLUGHIVE_HOME;
  }
  const target = daemonTarget(env);
  let token: string;
  try {
    token = loadOrCreateAdminToken(target.config.root, env).token;
  } catch (e) {
    throw new CliError(e instanceof Error ? e.message : String(e));
  }
  const link = dashboardUrl(target.baseUrl, token);
  const up = await daemonUp(target.localUrl);
  if (values.print) {
    if (!up) {
      io.err(`No daemon answers on ${target.baseUrl} yet; the link works once "plughive up" runs.`);
    }
    io.out(link);
    return EXIT_OK;
  }
  if (!up) {
    throw new CliError(
      `no plughive daemon answers on ${target.baseUrl}. Start it with "plughive up" (or pass --print for the sign-in link).`,
    );
  }
  if (await openInBrowser(link)) {
    io.out(`Opened the dashboard of ${target.baseUrl}`);
    return EXIT_OK;
  }
  throw new CliError('Could not open a browser. Run "plughive dashboard --print" for the link.');
}
