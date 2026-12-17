/**
 * Single-transaction receipt decoder CLI (V0 receipt/log-first workflow).
 *
 * Usage:
 *   bun run tools/receipt.ts --network <net> --tx <hash>
 *     [--wallet <address>] [--decimals <token=decimals,...>]
 *     [--rpc-url <url>] [--out <log-file>]
 *     [--db <path>]
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isNetwork, NETWORKS, type Network } from "../src/chains";
import { parseAddress, parseTxHash } from "../src/domain/ids";
import {
  analyzeReceipt,
  parseDecimalsArg,
  renderReceiptLogLine,
} from "../src/recon/receipt";
import { fetchEvmReceipt } from "../src/sources/evm-receipt";
import {
  buildReceiptEvidence,
  serializeReceiptEvidence,
} from "../src/recon/receipt-evidence";
import { Store } from "../src/store/store";

const USAGE = `Usage: bun run tools/receipt.ts --network <net> --tx <hash> [flags]

Flags:
  --network <net>       EVM network (${NETWORKS.filter((net) => net !== "solana").join(", ")})
  --tx <hash>           Transaction hash
  --wallet <address>    Wallet whose net token deltas to analyze
  --decimals <csv>      token=decimals pairs, e.g. 0xabc...=6,0xdef...=18
  --rpc-url <url>       Override the public JSON-RPC endpoint
  --out <log-file>      Write the rendered receipt log line
  --db <path>           Persist swap evidence into a SQLite store
  --help                Print this usage and exit 0
`;

const KNOWN_FLAGS = new Set([
  "network",
  "tx",
  "wallet",
  "decimals",
  "rpc-url",
  "out",
  "db",
]);

interface ReceiptFlags {
  help: boolean;
  values: Record<string, string>;
}

export function parseReceiptArgs(argv: string[]): ReceiptFlags {
  const values: Record<string, string> = {};
  let help = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === "--help" || token === "-h") {
      help = true;
      continue;
    }
    if (!token.startsWith("--")) {
      throw new Error(`unexpected argument: ${token}`);
    }
    const eq = token.indexOf("=");
    const name = eq === -1 ? token.slice(2) : token.slice(2, eq);
    if (!KNOWN_FLAGS.has(name)) throw new Error(`unknown flag --${name}`);
    if (eq !== -1) {
      values[name] = token.slice(eq + 1);
      continue;
    }
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new Error(`missing value for --${name}`);
    }
    values[name] = next;
    index += 1;
  }
  return { help, values };
}

function requireFlag(values: Record<string, string>, name: string): string {
  const value = values[name];
  if (value === undefined || value === "") {
    throw new Error(`missing required flag --${name}`);
  }
  return value;
}

function requireEvmNetwork(values: Record<string, string>): Network {
  const raw = requireFlag(values, "network");
  if (!isNetwork(raw)) {
    throw new Error(`unknown network: ${raw} (known: ${NETWORKS.join(", ")})`);
  }
  if (raw === "solana") {
    throw new Error("receipt analysis is EVM-only; Solana uses pre/post token balances");
  }
  return raw;
}

export async function main(argv: string[]): Promise<number> {
  try {
    const parsed = parseReceiptArgs(argv);
    if (parsed.help) {
      process.stdout.write(USAGE);
      return 0;
    }
    const network = requireEvmNetwork(parsed.values);
    const txHash = parseTxHash(requireFlag(parsed.values, "tx"), network);
    const walletRaw = parsed.values.wallet;
    const wallet =
      walletRaw === undefined || walletRaw === ""
        ? null
        : parseAddress(walletRaw, network);
    const decimals = parseDecimalsArg(parsed.values.decimals);
    const receipt = await fetchEvmReceipt(network, txHash, {
      rpcUrl: parsed.values["rpc-url"],
    });
    const analysis = analyzeReceipt({
      network,
      txHash,
      wallet,
      receipt,
      decimals,
    });
    const evidence = buildReceiptEvidence(analysis);
    const evidenceJson = serializeReceiptEvidence(evidence);
    const dbPath = parsed.values.db;
    if (dbPath !== undefined) {
      if (dbPath === "") throw new Error("missing value for --db");
      if (evidence.wallet === null) {
        const detail =
          evidence.walletResolution === "ambiguous"
            ? "wallet is ambiguous"
            : "wallet could not be resolved";
        throw new Error(
          `cannot persist evidence: ${detail}; pass --wallet <address> with --db`,
        );
      }
      const store = Store.open(dbPath);
      try {
        store.upsertSwapEvidence(evidence);
      } finally {
        store.close();
      }
    }
    const logLine = renderReceiptLogLine(analysis);
    const out = parsed.values.out;
    if (out !== undefined && out !== "") {
      const parent = dirname(out);
      if (parent !== "." && parent !== "") mkdirSync(parent, { recursive: true });
      writeFileSync(out, `${logLine}\n`, "utf8");
    }
    process.stdout.write(
      `${JSON.stringify({ command: "receipt", ...analysis, log: logLine, evidence: JSON.parse(evidenceJson) })}\n`,
    );
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`receipt: ${message}\n`);
    return 1;
  }
}

if (import.meta.main) {
  void main(process.argv.slice(2)).then((code) => {
    process.exit(code);
  });
}
