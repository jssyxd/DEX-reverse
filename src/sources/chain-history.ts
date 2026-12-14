/**
 * The history source for a chain, whichever source can serve it.
 *
 * A chain is read from its explorer when the explorer answers, and from the
 * chain's public RPC when it does not. The explorer is preferred because it
 * names the methods a transaction called and the decimals of every token,
 * which the RPC does not carry.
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
import { BLOCKSCOUT_HOSTS, RPC_HISTORY_NETWORKS } from "../chains";

/** The tokens a wallet has been seen moving, which the RPC filter needs. */
function tokensFromStore(store: Store) {
  return (network: Network, wallet: Address): TokenAddress[] =>
    store.listWalletTokens(network, wallet);
}

export interface ChainHistoryOptions {
  /** Override the explorer, for a test. */
  explorer?: WalletFlowSource & WalletTxSource;
  /** Override the RPC path, for a test. */
  rpc?: WalletFlowSource;
}

/**
 * Reads a wallet's history on any chain.
 *
 * The explorer is tried first. When it cannot answer, the chain's public RPC
 * serves the token movements, and the transactions come from the explorer
 * when it can answer them, or not at all.
 */
export class ChainHistory implements WalletFlowSource, WalletTxSource {
  private readonly explorer: WalletFlowSource & WalletTxSource;
  private readonly rpc: WalletFlowSource | null;

  constructor(
    private readonly store: Store,
    options: ChainHistoryOptions = {},
  ) {
    this.explorer = options.explorer ?? new Blockscout();
    this.rpc =
      options.rpc ??
      (RPC_HISTORY_NETWORKS.length > 0
        ? new RpcWalletFlows(tokensFromStore(store))
        : null);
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
    if (this.explorerWorks(network)) {
      try {
        const page = await this.explorer.walletFlows(network, wallet, cursor);
        // An explorer that answers with nothing is not answering. A chain
        // behind a challenge, or a broken one, comes back empty, and the
        // public RPC may still serve it.
        if (page.items.length > 0 || this.rpc === null) return page;
      } catch {
        // The explorer refused. The RPC may still serve the chain.
      }
    }
    if (this.rpc === null) return { items: [], next: null };
    return this.rpc.walletFlows(network, wallet, cursor);
  }

  async walletTransactions(
    network: Network,
    wallet: Address,
    cursor: string | null,
  ): Promise<Page<TxTick>> {
    if (!this.explorerWorks(network)) return { items: [], next: null };
    try {
      return await this.explorer.walletTransactions(network, wallet, cursor);
    } catch {
      return { items: [], next: null };
    }
  }

  /**
   * Whether the explorer is worth asking.
   *
   * A chain whose explorer is known to answer is asked. A chain with no
   * explorer at all is not, because the attempt would only cost a timeout.
   */
  private explorerWorks(network: Network): boolean {
    return ChainHistory.hasExplorer(network);
  }
}
