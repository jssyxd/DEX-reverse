/**
 * The history source for a chain, whichever source can serve it.
 *
 * EVM chains try the keyless Etherscan MCP first, then Blockscout where a
 * host exists, then the public-RPC flow source. A provider failure is
 * recorded and the next provider is tried; if every provider fails the
 * combined error is thrown so callers never mistake failure for exhaustion.
 * Solana has its own adapter.
 */
import type { Store } from "../store/store";
import type { Address, Network, TokenAddress } from "../domain/types";
import type {
  FlowTick,
  Page,
  TxTick,
  WalletFlowSource,
  WalletTxSource,
} from "./ports";
import { Blockscout } from "./blockscout";
import { RpcWalletFlows } from "./rpc";
import { SolanaHistory } from "./solana";
import type { SolanaTokenMetadataMap } from "./solana-token-metadata";
import { EtherscanMcp } from "./etherscan-mcp";
import { EtherscanV2 } from "./etherscan-v2";
import { Routescan, ROUTESCAN_CHAIN_IDS } from "./routescan";
import { SourceError } from "./ports";
import { BLOCKSCOUT_HOSTS, RPC_HISTORY_NETWORKS } from "../chains";

/** The tokens a wallet has been seen moving, which the RPC filter needs. */
function tokensFromStore(store: Store) {
  return (network: Network, wallet: Address): TokenAddress[] =>
    store.listWalletTokens(network, wallet);
}

export interface ChainHistoryOptions {
  /** Override the explorer, for a test. */
  explorer?: WalletFlowSource & WalletTxSource;
  /** Override every Etherscan source with one source, for a test. */
  etherscan?: WalletFlowSource & WalletTxSource;
  /** Override the keyed Etherscan V2 source, for a test. */
  etherscanV2?: WalletFlowSource & WalletTxSource;
  /** Override the keyless Etherscan MCP source, for a test. */
  etherscanMcp?: WalletFlowSource & WalletTxSource;
  /** Override the keyless Routescan source, for a test. */
  routescan?: WalletFlowSource & WalletTxSource;
  /** Override the RPC path, for a test. */
  rpc?: WalletFlowSource;
  /** Override the Solana path, for a test. */
  solana?: WalletFlowSource & WalletTxSource;
  /** History window cutoff carried into the Solana adapter. */
  sinceSec?: number;
  /** Solana token metadata forwarded into the Solana adapter. */
  solanaTokenMetadata?: SolanaTokenMetadataMap;
}

type Stream = "flows" | "txs";
export type ProviderId = "etherscan" | "blockscout" | "routescan" | "rpc";

/**
 * The fallback ladder for one stream, in the order sources are tried.
 *
 * This function is the executable rule: a source is listed only when it can
 * answer that stream. The public RPC serves token flows only, so a chain
 * without an Etherscan, Blockscout, or Routescan source has no transaction
 * fallback. A failed source is never reported as an exhausted page.
 */
export function historyProviderOrder(
  network: Network,
  stream: Stream,
  options: { hasRpc: boolean },
): ProviderId[] {
  const order: ProviderId[] = ["etherscan"];
  if (BLOCKSCOUT_HOSTS[network] !== undefined) order.push("blockscout");
  if (ROUTESCAN_CHAIN_IDS[network] !== undefined) order.push("routescan");
  if (
    stream === "flows" &&
    options.hasRpc &&
    RPC_HISTORY_NETWORKS.includes(network)
  ) {
    order.push("rpc");
  }
  return order;
}

const CURSOR_PREFIX: Record<ProviderId, string> = {
  etherscan: "et1|",
  blockscout: "bs1|",
  routescan: "rs1|",
  rpc: "rpc1|",
};

function encodeCursor(provider: string, cursor: string | null): string | null {
  if (cursor === null) return null;
  const prefix = CURSOR_PREFIX[provider as ProviderId];
  return prefix ? `${prefix}${cursor}` : cursor;
}

function decodeCursor(cursor: string | null): {
  preferred: ProviderId | null;
  inner: string | null;
} {
  if (!cursor) return { preferred: null, inner: null };
  for (const [provider, prefix] of Object.entries(CURSOR_PREFIX)) {
    if (cursor.startsWith(prefix)) {
      return {
        preferred: provider as ProviderId,
        inner: cursor.slice(prefix.length),
      };
    }
  }
  // A cursor written before provider encoding existed cannot be trusted
  // with the new primary source; restart cleanly and overwrite it.
  return { preferred: null, inner: null };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class ChainHistory implements WalletFlowSource, WalletTxSource {
  private readonly explorer: WalletFlowSource & WalletTxSource;
  private readonly etherscanCandidates: Array<{
    label: "etherscan-v2" | "etherscan-mcp" | "etherscan";
    source: WalletFlowSource & WalletTxSource;
  }>;
  /** Chains whose configured key cannot serve, learned from a typed refusal. */
  private readonly unsupportedV2Networks = new Set<Network>();
  private readonly routescan: WalletFlowSource & WalletTxSource;
  private readonly rpc: WalletFlowSource | null;
  private readonly solana: WalletFlowSource & WalletTxSource;

  constructor(
    private readonly store: Store,
    options: ChainHistoryOptions = {},
  ) {
    this.explorer = options.explorer ?? new Blockscout();
    const etherscanKey = process.env.ETHERSCAN_API_KEY?.trim();
    const etherscanV2 =
      options.etherscanV2 ??
      (etherscanKey ? new EtherscanV2({ apiKey: etherscanKey }) : null);
    const etherscanMcp = options.etherscanMcp ?? new EtherscanMcp();
    // Operators can skip the keyless MCP proxy (e.g. to use Blockscout or
    // Routescan on chains where those have a keyless source).
    const mcpDisabled = process.env.RECON_ETHERSCAN_MCP_DISABLED === "1";
    this.etherscanCandidates = options.etherscan
      ? [{ label: "etherscan", source: options.etherscan }]
      : [
          ...(etherscanV2
            ? [{ label: "etherscan-v2" as const, source: etherscanV2 }]
            : []),
          ...(mcpDisabled && !options.etherscanMcp
            ? []
            : [{ label: "etherscan-mcp" as const, source: etherscanMcp }]),
        ];
    this.routescan = options.routescan ?? new Routescan();
    this.rpc =
      options.rpc ??
      (RPC_HISTORY_NETWORKS.length > 0
        ? new RpcWalletFlows(tokensFromStore(store))
        : null);
    this.solana =
      options.solana ??
      new SolanaHistory(
        {
          ...(options.sinceSec !== undefined ? { sinceSec: options.sinceSec } : {}),
          ...(options.solanaTokenMetadata
            ? { tokenMetadata: options.solanaTokenMetadata }
            : {}),
        },
      );
  }

  /** Whether a chain has an explorer that can answer. */
  static hasExplorer(network: Network): boolean {
    return BLOCKSCOUT_HOSTS[network] !== undefined;
  }

  async walletFlows(
    network: Network,
    wallet: Address,
    cursor: string | null,
  ): Promise<Page<FlowTick>> {
    if (network === "solana") {
      const page = await this.solana.walletFlows(network, wallet, cursor);
      return { ...page, provider: page.provider ?? "solana" };
    }
    return this.fetchWithFailover<FlowTick>(network, wallet, cursor, "flows");
  }

  async walletTransactions(
    network: Network,
    wallet: Address,
    cursor: string | null,
  ): Promise<Page<TxTick>> {
    if (network === "solana") {
      const page = await this.solana.walletTransactions(network, wallet, cursor);
      return { ...page, provider: page.provider ?? "solana" };
    }
    return this.fetchWithFailover<TxTick>(network, wallet, cursor, "txs");
  }

  private providerOrder(network: Network, stream: Stream): ProviderId[] {
    return historyProviderOrder(network, stream, {
      hasRpc: this.rpc !== null,
    });
  }

  /**
   * Try the configured Etherscan sources in order. The keyed V2 source and
   * the keyless MCP source share one cursor shape, so a mid-walk failover
   * resumes on the same page and block window. A chain the key cannot serve
   * is remembered so later wallets skip the refusal.
   */
  private async callEtherscan<T>(
    stream: Stream,
    network: Network,
    wallet: Address,
    cursor: string | null,
  ): Promise<Page<T>> {
    const failures: string[] = [];
    for (const candidate of this.etherscanCandidates) {
      if (
        candidate.label === "etherscan-v2" &&
        this.unsupportedV2Networks.has(network)
      ) {
        continue;
      }
      try {
        const page =
          stream === "flows"
            ? await candidate.source.walletFlows(network, wallet, cursor)
            : await candidate.source.walletTransactions(network, wallet, cursor);
        return page as Page<T>;
      } catch (error) {
        const message = errorMessage(error);
        if (
          candidate.label === "etherscan-v2" &&
          error instanceof SourceError &&
          !error.retryable &&
          /not supported|upgrade your api plan|free api access/i.test(message)
        ) {
          this.unsupportedV2Networks.add(network);
        }
        failures.push(`${candidate.label}: ${message}`);
      }
    }
    throw new Error(
      failures.length > 0
        ? failures.join("; ")
        : "no Etherscan source configured",
    );
  }

  private async callProvider<T>(
    provider: ProviderId,
    stream: Stream,
    network: Network,
    wallet: Address,
    cursor: string | null,
  ): Promise<Page<T>> {
    if (provider === "etherscan") {
      return this.callEtherscan<T>(stream, network, wallet, cursor);
    }
    if (provider === "blockscout") {
      return stream === "flows"
        ? ((await this.explorer.walletFlows(network, wallet, cursor)) as Page<T>)
        : ((await this.explorer.walletTransactions(network, wallet, cursor)) as Page<T>);
    }
    if (provider === "routescan") {
      return stream === "flows"
        ? ((await this.routescan.walletFlows(network, wallet, cursor)) as Page<T>)
        : ((await this.routescan.walletTransactions(network, wallet, cursor)) as Page<T>);
    }
    if (this.rpc === null) {
      throw new Error(`no public RPC flow source for network: ${network}`);
    }
    return (await this.rpc.walletFlows(
      network,
      wallet,
      cursor,
    )) as Page<T>;
  }

  private async fetchWithFailover<T>(
    network: Network,
    wallet: Address,
    cursor: string | null,
    stream: Stream,
  ): Promise<Page<T>> {
    const decoded = decodeCursor(cursor);
    const order = this.providerOrder(network, stream);
    if (decoded.preferred && order.includes(decoded.preferred)) {
      order.splice(order.indexOf(decoded.preferred), 1);
      order.unshift(decoded.preferred);
    }

    const failures: string[] = [];
    for (const provider of order) {
      const inner = provider === decoded.preferred ? decoded.inner : null;
      try {
        const page = await this.callProvider<T>(provider, stream, network, wallet, inner);
        return {
          items: page.items,
          next: encodeCursor(provider, page.next),
          provider: page.provider ?? provider,
        };
      } catch (error) {
        failures.push(`${provider}: ${errorMessage(error)}`);
      }
    }
    throw new Error(
      `all history sources failed for ${network} ${wallet} (${stream}): ${failures.join("; ")}`,
    );
  }
}
