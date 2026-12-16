/**
 * Tiered candidate-wallet discovery from token holders on Blockscout.
 *
 * Reads each token's holder pages from the network's Blockscout host,
 * excludes contracts, lowercases and dedupes addresses, and keeps first-seen
 * order (token order, then holder page order). No pool trades or token
 * metrics are read, so every TierAddress has zero trade metrics and names
 * the tokens the wallet was seen holding.
 */
import { BLOCKSCOUT_HOSTS, type Network } from "../chains";
import { BLOCKSCOUT_MIN_INTERVAL_MS, fetchJson } from "../net/http";
import type { TierAddress, TierDiscoveryReport, TierSnapshot } from "./discover";

const DEFAULT_TARGETS = [10, 100, 1000, 2000];
const DEFAULT_HOLDER_PAGES = 4;

export interface DiscoverHolderOptions {
  network: Network;
  tokens: string[];
  /** Holder pages read per token. Default 4. */
  pages?: number;
  /** Stop as soon as this many unique holder wallets were seen. */
  maxWallets?: number;
  targets?: number[];
  minIntervalMs?: number;
}

interface HolderPage {
  items?: unknown;
  next_page_params?: Record<string, unknown> | null;
}

interface HolderItem {
  address: string;
}

function firstLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split(/\r?\n/)[0] ?? message;
}

function parseHolderItem(raw: unknown): HolderItem | null {
  if (typeof raw !== "object" || raw === null) return null;
  const address = (raw as Record<string, unknown>).address;
  if (typeof address !== "object" || address === null) return null;
  const record = address as Record<string, unknown>;
  if (record.is_contract === true) return null;
  const hash = record.hash;
  if (typeof hash !== "string" || hash.trim() === "") return null;
  return { address: hash.toLowerCase() };
}

function nextQuery(
  params: Record<string, unknown> | null | undefined,
): string | null {
  if (params === null || params === undefined) return null;
  const query = Object.entries(params)
    .map(([key, value]) => `${key}=${String(value)}`)
    .join("&");
  return query === "" ? null : query;
}

function tierSnapshots(ranked: TierAddress[], targets: number[]): TierSnapshot[] {
  return [...targets].sort((a, b) => a - b).map((target): TierSnapshot => {
    const addresses = ranked.slice(0, target);
    return {
      target,
      reached: ranked.length >= target,
      count: addresses.length,
      addresses,
    };
  });
}

export async function discoverHolderTiers(
  options: DiscoverHolderOptions,
): Promise<TierDiscoveryReport> {
  const host = BLOCKSCOUT_HOSTS[options.network];
  if (host === undefined) {
    throw new Error(
      `no Blockscout host configured for network: ${options.network}`,
    );
  }
  const targets = [...(options.targets ?? DEFAULT_TARGETS)].sort((a, b) => a - b);
  const pages = options.pages ?? DEFAULT_HOLDER_PAGES;
  const minIntervalMs = options.minIntervalMs ?? BLOCKSCOUT_MIN_INTERVAL_MS;
  const maxWallets = options.maxWallets;

  const holders = new Map<string, string[]>();
  const failureReasons: string[] = [];

  outer: for (const rawToken of options.tokens) {
    const token = rawToken.trim().toLowerCase();
    if (token === "") continue;
    let next: string | null = null;
    for (let page = 0; page < pages; page++) {
      const query = next === null ? "" : `?${next}`;
      let body: HolderPage;
      try {
        body = await fetchJson<HolderPage>(
          `${host}/api/v2/tokens/${token}/holders${query}`,
          { minIntervalMs },
        );
      } catch (error) {
        failureReasons.push(firstLine(error));
        break;
      }

      const items = Array.isArray(body.items) ? body.items : [];
      for (const rawItem of items) {
        const item = parseHolderItem(rawItem);
        if (item === null) continue;
        let tokensHeld = holders.get(item.address);
        if (tokensHeld === undefined) {
          if (maxWallets !== undefined && holders.size >= maxWallets) break outer;
          tokensHeld = [];
          holders.set(item.address, tokensHeld);
        }
        if (!tokensHeld.includes(token)) tokensHeld.push(token);
      }

      const nextParams = nextQuery(body.next_page_params);
      if (nextParams === null) break;
      next = nextParams;
    }
  }

  const ranked: TierAddress[] = [...holders.entries()].map(
    ([address, holderTokens], index): TierAddress => ({
      rank: index + 1,
      address,
      tradeCount: 0,
      buyCount: 0,
      sellCount: 0,
      totalVolumeUsd: 0,
      distinctPools: 0,
      firstSeenAt: 0,
      lastSeenAt: 0,
      source: "holder",
      holderTokens: [...holderTokens],
    }),
  );

  return {
    network: options.network,
    generatedAt: new Date().toISOString(),
    targets,
    poolsScanned: 0,
    poolsFailed: 0,
    tradesSeen: 0,
    uniqueWallets: ranked.length,
    tiers: tierSnapshots(ranked, targets),
    failureReasons,
    source: "holders",
  };
}
