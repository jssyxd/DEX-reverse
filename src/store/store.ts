/**
 * The SQLite store. One writer, one file.
 *
 * The facts are the trades and their legs. Everything else is derived from
 * them, so a repeated run lands on the same result instead of accumulating
 * counts twice.
 */
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { candidateId } from "../domain/ids";
import {
  serializeReceiptEvidence,
  type ReceiptEvidenceRecord,
} from "../recon/receipt-evidence";
import type {
  Address,
  Candidate,
  CandidateId,
  LegRow,
  Network,
  Pairing,
  PoolKey,
  SourceId,
  TokenAddress,
  TradeRecord,
  TxHash,
  Verdict,
} from "../domain/types";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS candidates (
  network          TEXT NOT NULL,
  address          TEXT NOT NULL,
  trade_count      INTEGER NOT NULL DEFAULT 0,
  buy_count        INTEGER NOT NULL DEFAULT 0,
  sell_count       INTEGER NOT NULL DEFAULT 0,
  total_volume_usd REAL NOT NULL DEFAULT 0,
  distinct_pools   INTEGER NOT NULL DEFAULT 0,
  first_seen_at    INTEGER NOT NULL,
  last_seen_at     INTEGER NOT NULL,
  rank             INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (network, address)
);
CREATE INDEX IF NOT EXISTS candidates_by_rank ON candidates (network, rank);
CREATE INDEX IF NOT EXISTS candidates_by_volume ON candidates (network, total_volume_usd DESC);

CREATE TABLE IF NOT EXISTS trades (
  network          TEXT NOT NULL,
  wallet           TEXT NOT NULL,
  tx_hash          TEXT NOT NULL,
  block_number     INTEGER NOT NULL,
  block_timestamp  INTEGER NOT NULL,
  method           TEXT,
  nonce            INTEGER,
  gas_used         TEXT,
  gas_limit        TEXT,
  gas_price        TEXT,
  fee_usd          REAL,
  fee_native       TEXT,
  volume_usd       REAL,
  side             TEXT,
  source           TEXT NOT NULL DEFAULT 'geckoterminal',
  PRIMARY KEY (network, wallet, tx_hash)
);
CREATE INDEX IF NOT EXISTS trades_by_wallet ON trades (network, wallet, block_timestamp);

CREATE TABLE IF NOT EXISTS trade_legs (
  network           TEXT NOT NULL,
  wallet            TEXT NOT NULL,
  tx_hash           TEXT NOT NULL,
  direction         TEXT NOT NULL,
  token             TEXT NOT NULL DEFAULT '',
  symbol            TEXT,
  decimals          INTEGER NOT NULL DEFAULT 0,
  amount_base_units TEXT NOT NULL,
  usd_value         REAL,
  PRIMARY KEY (network, wallet, tx_hash, direction, token)
);

CREATE TABLE IF NOT EXISTS trade_pools (
  network  TEXT NOT NULL,
  wallet   TEXT NOT NULL,
  tx_hash  TEXT NOT NULL,
  pool     TEXT NOT NULL,
  PRIMARY KEY (network, wallet, tx_hash, pool)
);

CREATE TABLE IF NOT EXISTS token_prices (
  network    TEXT NOT NULL,
  token      TEXT NOT NULL,
  usd_rate   REAL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (network, token)
);

CREATE TABLE IF NOT EXISTS verdicts (
  network        TEXT NOT NULL,
  address        TEXT NOT NULL,
  classification TEXT NOT NULL,
  confidence     REAL NOT NULL,
  features_json  TEXT NOT NULL,
  evidence_json  TEXT NOT NULL,
  rule_hypotheses_json TEXT NOT NULL DEFAULT '[]',
  computed_at    INTEGER NOT NULL,
  PRIMARY KEY (network, address)
);

CREATE TABLE IF NOT EXISTS cursors (
  scope       TEXT PRIMARY KEY,
  cursor      TEXT,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS swap_evidence (
  network       TEXT NOT NULL,
  tx_hash       TEXT NOT NULL,
  wallet        TEXT NOT NULL,
  block_number  INTEGER,
  action        TEXT NOT NULL,
  source        TEXT NOT NULL,
  confidence    REAL NOT NULL,
  evidence_json TEXT NOT NULL,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (network, tx_hash, wallet)
);
CREATE INDEX IF NOT EXISTS swap_evidence_by_wallet ON swap_evidence (network, wallet);
`;

interface CandidateRow {
  network: string;
  address: string;
  trade_count: number;
  buy_count: number;
  sell_count: number;
  total_volume_usd: number;
  distinct_pools: number;
  first_seen_at: number;
  last_seen_at: number;
  rank: number;
}

interface LegRowRaw {
  network: string;
  wallet: string;
  tx_hash: string;
  direction: string;
  token: string;
  symbol: string | null;
  decimals: number;
  amount_base_units: string;
  usd_value: number | null;
}

interface TransactionRow {
  network: string;
  wallet: string;
  tx_hash: string;
  block_number: number;
  block_timestamp: number;
  method: string | null;
  nonce: number | null;
  gas_used: string | null;
  gas_limit: string | null;
  gas_price: string | null;
  fee_usd: number | null;
  fee_native: string | null;
  volume_usd: number | null;
  side: string | null;
  source: string;
}

/** A trade as it arrives from a source, before the store merges it with others. */
export interface TradeInput {
  network: Network;
  wallet: Address;
  txHash: TxHash;
  blockNumber: number;
  blockTimestamp: number;
  /** Which source described this trade. */
  source: SourceId;
  method?: string | null;
  nonce?: number | null;
  gasUsed?: bigint | null;
  gasLimit?: bigint | null;
  gasPrice?: bigint | null;
  feeUsd?: number | null;
  /** Native-coin fee in base units (wei / lamports). */
  feeNative?: bigint | null;
  volumeUsd?: number | null;
  side?: "buy" | "sell" | null;
  legs?: LegRow[];
}

/** A token movement as it arrives from a source. */
export interface LegInput {
  network: Network;
  wallet: Address;
  txHash: TxHash;
  direction: "in" | "out";
  token: TokenAddress | null;
  symbol: string | null;
  decimals: number;
  amountBaseUnits: bigint;
  usdValue: number | null;
}

export class Store {
  readonly db: Database;

  private constructor(db: Database) {
    this.db = db;
  }

  static open(path: string): Store {
    if (path !== ":memory:") {
      const directory = dirname(path);
      if (directory !== ".") mkdirSync(directory, { recursive: true });
    }
    const db = new Database(path, { create: true });
    db.run("PRAGMA journal_mode = WAL");
    db.run("PRAGMA synchronous = NORMAL");
    db.run("PRAGMA busy_timeout = 5000");
    db.exec(SCHEMA);
    // Idempotent migration: pre-existing databases predate the fee_native
    // column, so add it when the schema does not already have it.
    const columns = db.query<{ name: string }, []>("PRAGMA table_info(trades)").all();
    if (!columns.some((column) => column.name === "fee_native")) {
      db.exec("ALTER TABLE trades ADD COLUMN fee_native TEXT");
    }
    const verdictColumns = db.query<{ name: string }, []>("PRAGMA table_info(verdicts)").all();
    if (!verdictColumns.some((column) => column.name === "rule_hypotheses_json")) {
      db.exec("ALTER TABLE verdicts ADD COLUMN rule_hypotheses_json TEXT NOT NULL DEFAULT '[]'");
    }
    return new Store(db);
  }

  close(): void {
    this.db.close();
  }

  /** Run a group of synchronous writes in one transaction. */
  withTransaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  // ---------------------------------------------------------------- cursors

  /** Where a resumable fetch left off. */
  getCursor(scope: string): string | null {
    const row = this.db
      .query<{ cursor: string | null }, [string]>("SELECT cursor FROM cursors WHERE scope = ?")
      .get(scope);
    return row?.cursor ?? null;
  }

  setCursor(scope: string, cursor: string | null): void {
    this.db
      .query(
        `INSERT INTO cursors (scope, cursor, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(scope) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at`,
      )
      .run(scope, cursor, Date.now());
  }

  // ------------------------------------------------------------------ legs

  /**
   * Store one token movement.
   *
   * The key is the transaction, the direction, and the token. A source that
   * reports the same movement twice, or a second source that reports the
   * same movement, both land on one row.
   *
   * A zero amount means the source could not read the amount, never that
   * the movement was of nothing. So when two writers disagree, the non-zero
   * amount wins. Discovery reports amounts as human decimals on some
   * chains, which parse to zero; history reports base units, and that value
   * must not be lost to the writer that ran first.
   */
  upsertLeg(leg: LegInput): void {
    this.db
      .query(
        `INSERT INTO trade_legs (
           network, wallet, tx_hash, direction, token, symbol, decimals,
           amount_base_units, usd_value
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(network, wallet, tx_hash, direction, token) DO UPDATE SET
           symbol = COALESCE(trade_legs.symbol, excluded.symbol),
           decimals = CASE WHEN trade_legs.decimals = 0 THEN excluded.decimals ELSE trade_legs.decimals END,
           amount_base_units = CASE
             WHEN trade_legs.amount_base_units = '0' THEN excluded.amount_base_units
             ELSE trade_legs.amount_base_units
           END,
           usd_value = COALESCE(trade_legs.usd_value, excluded.usd_value)`,
      )
      .run(
        leg.network,
        leg.wallet,
        leg.txHash,
        leg.direction,
        leg.token ?? "",
        leg.symbol,
        leg.decimals,
        leg.amountBaseUnits.toString(),
        leg.usdValue,
      );
  }

  listLegs(network: Network, wallet: Address): LegRow[] {
    const rows = this.db
      .query<LegRowRaw, [Network, string]>(
        `SELECT * FROM trade_legs WHERE network = ? AND wallet = ?
         ORDER BY tx_hash ASC, direction ASC, token ASC`,
      )
      .all(network, wallet);
    return rows.map((row) => ({
      network: row.network as Network,
      wallet: row.wallet as Address,
      txHash: row.tx_hash as TxHash,
      blockNumber: 0,
      blockTimestamp: 0,
      token: row.token === "" ? null : (row.token as LegRow["token"]),
      symbol: row.symbol,
      decimals: row.decimals,
      direction: row.direction as "in" | "out",
      amountBaseUnits: BigInt(row.amount_base_units),
      usdValue: row.usd_value,
    }));
  }

  /**
   * Replace the amount and USD of a derived native leg after a retry merged
   * more native transfers for the transaction. Native legs have token = ''.
   */
  replaceNativeLeg(
    network: Network,
    wallet: Address,
    txHash: TxHash,
    direction: "in" | "out",
    amountBaseUnits: bigint,
    usdValue: number | null,
  ): number {
    const result = this.db
      .query(
        `UPDATE trade_legs SET amount_base_units = ?, usd_value = ?
         WHERE network = ? AND wallet = ? AND tx_hash = ? AND direction = ? AND token = ''`,
      )
      .run(amountBaseUnits.toString(), usdValue, network, wallet, txHash, direction);
    return result.changes;
  }

  // ------------------------------------------------------------ transactions

  /**
   * Store one transaction. A second source describing the same transaction
   * fills in the fields the first one left empty instead of creating a
   * second row.
   */
  upsertTrade(trade: TradeInput): void {
    this.db
      .query(
        `INSERT INTO trades (
           network, wallet, tx_hash, block_number, block_timestamp, method, nonce,
           gas_used, gas_limit, gas_price, fee_usd, fee_native, volume_usd, side, source
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(network, wallet, tx_hash) DO UPDATE SET
           method = COALESCE(trades.method, excluded.method),
           nonce = COALESCE(trades.nonce, excluded.nonce),
           gas_used = COALESCE(trades.gas_used, excluded.gas_used),
           gas_limit = COALESCE(trades.gas_limit, excluded.gas_limit),
           gas_price = COALESCE(trades.gas_price, excluded.gas_price),
           fee_usd = COALESCE(trades.fee_usd, excluded.fee_usd),
           fee_native = COALESCE(trades.fee_native, excluded.fee_native),
           volume_usd = COALESCE(trades.volume_usd, excluded.volume_usd),
           side = COALESCE(trades.side, excluded.side)`,
      )
      .run(
        trade.network,
        trade.wallet,
        trade.txHash,
        trade.blockNumber,
        trade.blockTimestamp,
        trade.method ?? null,
        trade.nonce ?? null,
        trade.gasUsed?.toString() ?? null,
        trade.gasLimit?.toString() ?? null,
        trade.gasPrice?.toString() ?? null,
        trade.feeUsd ?? null,
        trade.feeNative?.toString() ?? null,
        trade.volumeUsd ?? null,
        trade.side ?? null,
        trade.source,
      );
  }

  /** Overwrite the method label of one existing trade row (used by enrichment decoding). */
  setTradeMethod(network: Network, wallet: Address, txHash: TxHash, method: string): void {
    this.db
      .query(
        `UPDATE trades SET method = ? WHERE network = ? AND wallet = ? AND tx_hash = ?`,
      )
      .run(method, network, wallet, txHash);
  }

  /**
   * Overwrite the persisted USD volume of one trade row after enrichment
   * corrected a derived native leg. Callers guard source-provided volumes.
   */
  setTradeVolume(
    network: Network,
    wallet: Address,
    txHash: TxHash,
    volumeUsd: number | null,
  ): number {
    const result = this.db
      .query(
        `UPDATE trades SET volume_usd = ? WHERE network = ? AND wallet = ? AND tx_hash = ?`,
      )
      .run(volumeUsd, network, wallet, txHash);
    return result.changes;
  }

  /** Record which pool a trade happened in. */
  linkPool(
    network: Network,
    wallet: Address,
    txHash: TxHash,
    pool: PoolKey,
  ): void {
    this.db
      .query(
        `INSERT OR IGNORE INTO trade_pools (network, wallet, tx_hash, pool) VALUES (?, ?, ?, ?)`,
      )
      .run(network, wallet, txHash, pool);
  }

  /** Visible trades whose timestamp is inside [sinceSec, untilSec]. */
  listTradesInWindow(
    network: Network,
    wallet: Address,
    sinceSec: number,
    untilSec: number,
  ): TradeRecord[] {
    return this.listTrades(network, wallet).filter(
      (trade) => trade.blockTimestamp >= sinceSec && trade.blockTimestamp <= untilSec,
    );
  }

  listTrades(network: Network, wallet: Address): TradeRecord[] {
    const rows = this.db
      .query<TransactionRow, [Network, string]>(
        `SELECT * FROM trades WHERE network = ? AND wallet = ?
         ORDER BY block_timestamp ASC, tx_hash ASC`,
      )
      .all(network, wallet);
    const legs = this.listLegs(network, wallet);

    const legsByTx = new Map<string, LegRow[]>();
    for (const leg of legs) {
      const list = legsByTx.get(leg.txHash) ?? [];
      list.push(leg);
      legsByTx.set(leg.txHash, list);
    }

    return rows.map((row) => {
      const txLegs = legsByTx.get(row.tx_hash) ?? [];
      const hasOut = txLegs.some((leg) => leg.direction === "out");
      const hasIn = txLegs.some((leg) => leg.direction === "in");
      const pairing: Pairing =
        hasOut && hasIn ? "paired" : hasOut || hasIn ? "partial" : "unknown";
      return {
        network: row.network as Network,
        wallet: row.wallet as Address,
        txHash: row.tx_hash as TxHash,
        blockNumber: row.block_number,
        blockTimestamp: row.block_timestamp,
        source: row.source as SourceId,
        side: (row.side as "buy" | "sell" | null) ?? null,
        method: row.method,
        nonce: row.nonce,
        gasUsed: row.gas_used === null ? null : BigInt(row.gas_used),
        gasLimit: row.gas_limit === null ? null : BigInt(row.gas_limit),
        gasPrice: row.gas_price === null ? null : BigInt(row.gas_price),
        feeUsd: row.fee_usd,
        feeNative: row.fee_native === null ? null : BigInt(row.fee_native),
        pairing,
        volumeUsd: row.volume_usd,
        legs: txLegs,
      };
    }).filter(
      // A transaction the wallet sent that moved no value for it, such as
      // an approval, is not a trade. Only value-moving transactions count.
      (trade) =>
        trade.legs.length > 0 || trade.volumeUsd !== null || trade.side !== null,
    );
  }

  /**
   * The tokens a wallet has been seen moving.
   *
   * The public RPC can only filter logs by a contract address, so the caller
   * needs the token list. The pool trades already named them.
   */
  listWalletTokens(network: Network, wallet: Address): TokenAddress[] {
    const rows = this.db
      .query<{ token: string }, [Network, string]>(
        `SELECT DISTINCT token FROM trade_legs
         WHERE network = ? AND wallet = ? AND token != ''`,
      )
      .all(network, wallet);
    return rows.map((row) => row.token as TokenAddress);
  }

  // ------------------------------------------------------------ token prices

  /**
   * The cached USD price of a token.
   *
   * A token with no rate is cached as a miss, so the caller does not ask
   * the source about it again on every movement.
   */
  getTokenPrice(network: Network, token: TokenAddress): number | null {
    const row = this.db
      .query<{ usd_rate: number | null }, [Network, string]>(
        "SELECT usd_rate FROM token_prices WHERE network = ? AND token = ?",
      )
      .get(network, token);
    if (!row) return null;
    return row.usd_rate;
  }

  /** True when the price of a token was already looked up, whatever the answer. */
  hasTokenPrice(network: Network, token: TokenAddress): boolean {
    const row = this.db
      .query<{ token: string }, [Network, string]>(
        "SELECT token FROM token_prices WHERE network = ? AND token = ?",
      )
      .get(network, token);
    return row !== undefined && row !== null;
  }

  setTokenPrice(network: Network, token: TokenAddress, usdRate: number | null): void {
    this.db
      .query(
        `INSERT INTO token_prices (network, token, usd_rate, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(network, token) DO UPDATE SET
           usd_rate = excluded.usd_rate, updated_at = excluded.updated_at`,
      )
      .run(network, token, usdRate, Date.now());
  }

  // ------------------------------------------------------------- candidates

  /**
   * Recompute the candidates of a network from the stored trades. The
   * counts come out of the facts, so running discovery twice gives the same
   * table as running it once.
   */
  rebuildCandidates(network: Network): void {
    this.db
      .query(
        `DELETE FROM candidates
         WHERE network = ?
           AND NOT EXISTS (
             SELECT 1 FROM trades t WHERE t.network = candidates.network AND t.wallet = candidates.address
           )`,
      )
      .run(network);

    this.db
      .query(
        `INSERT INTO candidates (
           network, address, trade_count, buy_count, sell_count, total_volume_usd,
           distinct_pools, first_seen_at, last_seen_at, rank
         )
         SELECT
           t.network,
           t.wallet,
           COUNT(*),
           SUM(CASE WHEN t.side = 'buy' THEN 1 ELSE 0 END),
           SUM(CASE WHEN t.side = 'sell' THEN 1 ELSE 0 END),
           COALESCE(SUM(t.volume_usd), 0),
           (SELECT COUNT(DISTINCT p.pool) FROM trade_pools p
             WHERE p.network = t.network AND p.wallet = t.wallet),
           MIN(t.block_timestamp),
           MAX(t.block_timestamp),
           0
         FROM trades t
         WHERE t.network = ?
         GROUP BY t.network, t.wallet
         ON CONFLICT(network, address) DO UPDATE SET
           trade_count = excluded.trade_count,
           buy_count = excluded.buy_count,
           sell_count = excluded.sell_count,
           total_volume_usd = excluded.total_volume_usd,
           distinct_pools = excluded.distinct_pools,
           first_seen_at = excluded.first_seen_at,
           last_seen_at = excluded.last_seen_at`,
      )
      .run(network);

    this.assignRanks(network);
  }

  /** Rewrite the dense rank of one network from the current volume ordering. */
  assignRanks(network: Network): void {
    const rows = this.db
      .query<{ address: string }, [Network]>(
        "SELECT address FROM candidates WHERE network = ? ORDER BY total_volume_usd DESC, address ASC",
      )
      .all(network);
    const update = this.db.query(
      "UPDATE candidates SET rank = ? WHERE network = ? AND address = ?",
    );
    this.db.transaction(() => {
      rows.forEach((row, index) => update.run(index + 1, network, row.address));
    })();
  }

  listCandidates(network: Network, limit: number): Candidate[] {
    const rows = this.db
      .query<CandidateRow, [Network, number]>(
        "SELECT * FROM candidates WHERE network = ? ORDER BY rank ASC LIMIT ?",
      )
      .all(network, limit);
    return rows.map(toCandidate);
  }

  getCandidate(id: CandidateId): Candidate | null {
    const sep = id.indexOf(":");
    const network = id.slice(0, sep) as Network;
    const address = id.slice(sep + 1);
    const row = this.db
      .query<CandidateRow, [Network, string]>(
        "SELECT * FROM candidates WHERE network = ? AND address = ?",
      )
      .get(network, address);
    return row ? toCandidate(row) : null;
  }

  // --------------------------------------------------------------- verdicts

  upsertVerdict(verdict: Verdict): void {
    this.db
      .query(
        `INSERT INTO verdicts (network, address, classification, confidence, features_json, evidence_json, rule_hypotheses_json, computed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(network, address) DO UPDATE SET
           classification = excluded.classification,
           confidence = excluded.confidence,
           features_json = excluded.features_json,
           evidence_json = excluded.evidence_json,
           rule_hypotheses_json = excluded.rule_hypotheses_json,
           computed_at = excluded.computed_at`,
      )
      .run(
        verdict.network,
        verdict.address,
        verdict.classification,
        verdict.confidence,
        JSON.stringify(verdict.features),
        JSON.stringify(verdict.evidence),
        JSON.stringify(verdict.ruleHypotheses),
        verdict.computedAt,
      );
  }

  getVerdict(id: CandidateId): Verdict | null {
    const sep = id.indexOf(":");
    const network = id.slice(0, sep) as Network;
    const address = id.slice(sep + 1);
    const row = this.db
      .query<
        {
          network: string;
          address: string;
          classification: string;
          confidence: number;
          features_json: string;
          evidence_json: string;
          rule_hypotheses_json: string;
          computed_at: number;
        },
        [Network, string]
      >("SELECT * FROM verdicts WHERE network = ? AND address = ?")
      .get(network, address);
    if (!row) return null;
    return {
      candidateId: candidateId(row.network as Network, row.address as Address),
      network: row.network as Network,
      address: row.address as Address,
      classification: row.classification as Verdict["classification"],
      confidence: row.confidence,
      features: JSON.parse(row.features_json),
      evidence: JSON.parse(row.evidence_json),
      ruleHypotheses: JSON.parse(row.rule_hypotheses_json),
      computedAt: row.computed_at,
    };
  }

  // ----------------------------------------------------------- swap evidence

  /**
   * Store one decoded receipt evidence record, keyed by
   * `(network, tx_hash, wallet)`. Re-running the same transaction updates
   * the same row instead of adding another.
   */
  upsertSwapEvidence(record: ReceiptEvidenceRecord, updatedAt: number = Date.now()): void {
    if (record.wallet === null || record.wallet === "") {
      throw new Error(
        `cannot store swap evidence without a resolved wallet (${record.network}:${record.txHash})`,
      );
    }
    const evidenceJson = serializeReceiptEvidence(record);
    this.db
      .query(
        `INSERT INTO swap_evidence (
           network, tx_hash, wallet, block_number, action, source, confidence, evidence_json, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(network, tx_hash, wallet) DO UPDATE SET
           block_number = excluded.block_number,
           action = excluded.action,
           source = excluded.source,
           confidence = excluded.confidence,
           evidence_json = excluded.evidence_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        record.network,
        record.txHash,
        record.wallet,
        record.blockNumber,
        record.action,
        record.source,
        record.confidence,
        evidenceJson,
        updatedAt,
      );
  }

  getSwapEvidence(
    network: Network,
    txHash: string,
    wallet: string,
  ): ReceiptEvidenceRecord | null {
    const row = this.db
      .query<{ evidence_json: string }, [Network, string, string]>(
        `SELECT evidence_json FROM swap_evidence
         WHERE network = ? AND tx_hash = ? AND wallet = ?`,
      )
      .get(network, txHash, wallet);
    if (!row) return null;
    return JSON.parse(row.evidence_json) as ReceiptEvidenceRecord;
  }

  listSwapEvidence(network: Network, wallet?: string): ReceiptEvidenceRecord[] {
    const rows = wallet === undefined
      ? this.db
          .query<{ evidence_json: string }, [Network]>(
            `SELECT evidence_json FROM swap_evidence
             WHERE network = ?
             ORDER BY block_number ASC, tx_hash ASC, wallet ASC`,
          )
          .all(network)
      : this.db
          .query<{ evidence_json: string }, [Network, string]>(
            `SELECT evidence_json FROM swap_evidence
             WHERE network = ? AND wallet = ?
             ORDER BY block_number ASC, tx_hash ASC, wallet ASC`,
          )
          .all(network, wallet);
    return rows.map((row) => JSON.parse(row.evidence_json) as ReceiptEvidenceRecord);
  }
}

function toCandidate(row: CandidateRow): Candidate {
  return {
    id: candidateId(row.network as Network, row.address as Address),
    network: row.network as Network,
    address: row.address as Address,
    tradeCount: row.trade_count,
    buyCount: row.buy_count,
    sellCount: row.sell_count,
    totalVolumeUsd: row.total_volume_usd,
    distinctPools: row.distinct_pools,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    rank: row.rank,
  };
}
