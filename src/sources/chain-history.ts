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
import { EtherscanMcp } from "./etherscan-mcp";
import { EtherscanV2 } from "./etherscan-v2";
import { Routescan } from "./routescan";
import { BLOCKSCOUT_HOSTS, RPC_HISTORY_NETWORKS } from "../chains";

/** The tokens a wallet has been seen moving, which the RPC filter needs. */
function tokensFromStore(store: Store) {
  return (network: Network, wallet: Address): TokenAddress[] =>
    store.listWalletTokens(network, wallet);
}

export interface ChainHistoryOptions {
  /** Override the explorer, for a test. */
  explorer?: WalletFlowSource & WalletTxSource;
  /** Override the keyless Etherscan MCP source, for a test. */
  etherscan?: WalletFlowSource & WalletTxSource;
  /** Override the keyless Routescan source, for a test. */
  routescan?: WalletFlowSource & WalletTxSource;
  /** Override the RPC path, for a test. */
  rpc?: WalletFlowSource;
  /** Override the Solana path, for a test. */
  solana?: WalletFlowSource & WalletTxSource;
}

type Stream = "flows" | "txs";
type ProviderId = "etherscan" | "blockscout" | "routescan" | "rpc";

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
  private readonly etherscan: WalletFlowSource & WalletTxSource;
  private readonly routescan: WalletFlowSource & WalletTxSource;
  private readonly rpc: WalletFlowSource | null;
  private readonly solana: WalletFlowSource & WalletTxSource;

  constructor(
    private readonly store: Store,
    options: ChainHistoryOptions = {},
  ) {
    this.explorer = options.explorer ?? new Blockscout();
    const etherscanKey = process.env.ETHERSCAN_API_KEY?.trim();
    this.etherscan =
      options.etherscan ??
      (etherscanKey ? new EtherscanV2({ apiKey: etherscanKey }) : new EtherscanMcp());
    this.routescan = options.routescan ?? new Routescan();
    this.rpc =
      options.rpc ??
      (RPC_HISTORY_NETWORKS.length > 0
        ? new RpcWalletFlows(tokensFromStore(store))
        : null);
    this.solana = options.solana ?? new SolanaHistory();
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
    const order: ProviderId[] = ["etherscan"];
    if (ChainHistory.hasExplorer(network)) order.push("blockscout");
    if (network === "avax" || network === "eth") order.push("routescan");
    if (stream === "flows" && this.rpc !== null) order.push("rpc");
    return order;
  }

  private async callProvider<T>(
    provider: ProviderId,
    stream: Stream,
    network: Network,
    wallet: Address,
    cursor: string | null,
  ): Promise<Page<T>> {
    if (provider === "etherscan") {
      return stream === "flows"
        ? ((await this.etherscan.walletFlows(network, wallet, cursor)) as Page<T>)
        : ((await this.etherscan.walletTransactions(network, wallet, cursor)) as Page<T>);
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
