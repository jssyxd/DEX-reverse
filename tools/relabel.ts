/**
 * Re-derive the labels from the stored structure.
 *
 * The structure of a wallet's transactions is read once and stored. The
 * rules that turn that structure into a label can then be sharpened
 * without paying for the reading again.
 */
import { isRouterCall } from "./harvest";

export interface StoredStructure {
  distinctCounterparties: number;
  approvals: number;
  routerCalls: number;
  plainCoinSends: number;
}

export type Label = "bot" | "human";

export interface Labelling {
  label: Label;
  reason: string;
}

/**
 * The label of a wallet, from the shape of its transactions.
 *
 * A bot fronts one solver contract and sends its orders there. It reaches
 * no other contract, approves nothing, and never moves coin to a peer,
 * because it has no peers.
 *
 * A person reaches several contracts, and moves coin between addresses
 * that are their own. A person who trades through a router approves the
 * router's tokens, so approvals alone do not make a person.
 *
 * A wallet that fits neither is left out. A sniper that calls the router
 * and approves a token for every pair it buys looks like a trader on the
 * outside, so the label must not be handed out on that evidence alone.
 */
export function labelFromStructure(structure: StoredStructure): Labelling | null {
  const { distinctCounterparties, approvals, routerCalls, plainCoinSends } = structure;

  if (distinctCounterparties === 1 && plainCoinSends === 0) {
    return {
      label: "bot",
      reason: "every transaction goes to one counterparty and none carries plain coin to a peer",
    };
  }

  // A person withdraws coin to addresses of their own, and does it more
  // than once. A program that pays out does it to one address, so the
  // count of peers separates the two. The requirement of several peers
  // also keeps a bot that pays its owner out of this class.
  if (distinctCounterparties >= 3 && plainCoinSends >= 3) {
    return {
      label: "human",
      reason: "moves plain coin to several addresses of its own",
    };
  }

  return null;
}

/**
 * The structure of a wallet's transactions, as the label reads it.
 */
export function structureOf(transactions: Array<{
  method: string | null;
  to: string;
  value: string;
}>): StoredStructure {
  const counterparties = new Set(transactions.map((tx) => tx.to));
  const approvals = transactions.filter((tx) => tx.method?.startsWith("approve(")).length;
  const routerCalls = transactions.filter((tx) => isRouterCall(tx.method)).length;
  const plainCoinSends = transactions.filter(
    (tx) => tx.method === null && BigInt(tx.value === "0" ? "0" : tx.value) > 0n,
  ).length;
  return {
    distinctCounterparties: counterparties.size,
    approvals,
    routerCalls,
    plainCoinSends,
  };
}
