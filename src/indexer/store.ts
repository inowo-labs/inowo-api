import Database from "better-sqlite3";
import { mkdirSync } from "fs";
import { dirname } from "path";
import type { rpc as SorobanRpc } from "@stellar/stellar-sdk";
import { SCHEMA_SQL } from "./schema";
import { decodeEvent, type DecodedEvent } from "./decode";

export type IndexerDb = ReturnType<typeof openIndexerDb>;

export interface RefundRow {
  type: "ticket" | "sponsorship";
  address: string;
  amount: string;
  ticketId: number | null;
  ledger: number;
  ledgerClosedAt: string;
  txHash: string;
}

export interface ActivityRow {
  eventId: number;
  amount: string | null;
  ticketId: number | null;
  ledger: number;
  ledgerClosedAt: string;
  txHash: string;
}

export interface TicketTransferRow {
  from: string;
  to: string;
  ledger: number;
  ledgerClosedAt: string;
  txHash: string;
}

export interface RefundActivityRow extends ActivityRow {
  type: "ticket" | "sponsorship";
}

export const FEED_EVENT_TYPES = [
  "event_created",
  "sponsored",
  "ticket_purchased",
  "funds_released",
  "ticket_refunded",
  "sponsorship_refunded",
  "ticket_transferred",
] as const;

export type FeedEventType = (typeof FEED_EVENT_TYPES)[number];

/** Optional filters for the platform-wide feed. */
export interface FeedFilter {
  /** Only these types; undefined or empty means every type. */
  types?: readonly FeedEventType[];
  /** Only this event's rows; undefined means every event. */
  eventId?: number;
}

export interface FeedRow {
  type: FeedEventType;
  eventId: number;
  address: string;
  amount: string | null;
  ticketId: number | null;
  ledger: number;
  ledgerClosedAt: string;
  txHash: string;
}

function feedParams(filter: FeedFilter): { types: string | null; event_id: number | null } {
  return {
    types: filter.types?.length ? `,${filter.types.join(",")},` : null,
    event_id: filter.eventId ?? null,
  };
}

export function openIndexerDb(path: string) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.exec(SCHEMA_SQL);

  const insertStatements = new Map<string, Database.Statement>();
  function insertStatementFor(decoded: DecodedEvent): Database.Statement {
    let stmt = insertStatements.get(decoded.table);
    if (!stmt) {
      const columns = ["id", "ledger", "ledger_closed_at", "tx_hash", ...Object.keys(decoded.columns)];
      const placeholders = columns.map((c) => `@${c}`).join(", ");
      // INSERT OR IGNORE: re-processing an event already stored (e.g. after a
      // crash before the cursor advanced) is a no-op, not a duplicate row.
      stmt = db.prepare(
        `INSERT OR IGNORE INTO "${decoded.table}" (${columns.map((c) => `"${c}"`).join(", ")}) VALUES (${placeholders})`
      );
      insertStatements.set(decoded.table, stmt);
    }
    return stmt;
  }

  const getCursorStmt = db.prepare("SELECT cursor, last_ledger FROM cursor WHERE id = 1");
  const setCursorStmt = db.prepare(
    `INSERT INTO cursor (id, cursor, last_ledger, updated_at) VALUES (1, @cursor, @last_ledger, @updated_at)
     ON CONFLICT(id) DO UPDATE SET cursor = @cursor, last_ledger = @last_ledger, updated_at = @updated_at`
  );

  // Refunds aren't stored as their own list on-chain; this is the union of
  // the two events a cancelled event's refunds are published as, newest first.
  const listRefundsStmt = db.prepare(`
    SELECT 'ticket' AS type, owner AS address, ticket_id AS ticketId, amount,
           ledger, ledger_closed_at AS ledgerClosedAt, tx_hash AS txHash, id
      FROM ticket_refunded WHERE event_id = @event_id
    UNION ALL
    SELECT 'sponsorship' AS type, sponsor AS address, NULL AS ticketId, amount,
           ledger, ledger_closed_at AS ledgerClosedAt, tx_hash AS txHash, id
      FROM sponsorship_refunded WHERE event_id = @event_id
    ORDER BY ledger DESC, id DESC
  `);

  // One prepared statement per activity section — each scoped by address on
  // a different column, so a single shared query shape doesn't fit.
  const listOrganizedStmt = db.prepare(`
    SELECT event_id AS eventId, NULL AS amount, NULL AS ticketId,
           ledger, ledger_closed_at AS ledgerClosedAt, tx_hash AS txHash
      FROM event_created WHERE organizer = @address
    ORDER BY ledger DESC, id DESC LIMIT @limit OFFSET @offset
  `);
  const listSponsorshipsStmt = db.prepare(`
    SELECT event_id AS eventId, amount, NULL AS ticketId,
           ledger, ledger_closed_at AS ledgerClosedAt, tx_hash AS txHash
      FROM sponsored WHERE sponsor = @address
    ORDER BY ledger DESC, id DESC LIMIT @limit OFFSET @offset
  `);
  const listTicketsStmt = db.prepare(`
    SELECT event_id AS eventId, price AS amount, ticket_id AS ticketId,
           ledger, ledger_closed_at AS ledgerClosedAt, tx_hash AS txHash
      FROM ticket_purchased WHERE buyer = @address
    ORDER BY ledger DESC, id DESC LIMIT @limit OFFSET @offset
  `);
  const listPayoutsReceivedStmt = db.prepare(`
    SELECT event_id AS eventId, amount, NULL AS ticketId,
           ledger, ledger_closed_at AS ledgerClosedAt, tx_hash AS txHash
      FROM funds_released WHERE recipient = @address
    ORDER BY ledger DESC, id DESC LIMIT @limit OFFSET @offset
  `);
  const listPayoutAmountsReceivedStmt = db.prepare(`
    SELECT amount FROM funds_released WHERE recipient = @address
  `);
  const listRefundsByAddressStmt = db.prepare(`
    SELECT 'ticket' AS type, event_id AS eventId, amount, ticket_id AS ticketId,
           ledger, ledger_closed_at AS ledgerClosedAt, tx_hash AS txHash, id
      FROM ticket_refunded WHERE owner = @address
    UNION ALL
    SELECT 'sponsorship' AS type, event_id AS eventId, amount, NULL AS ticketId,
           ledger, ledger_closed_at AS ledgerClosedAt, tx_hash AS txHash, id
      FROM sponsorship_refunded WHERE sponsor = @address
    ORDER BY ledger DESC, id DESC LIMIT @limit OFFSET @offset
  `);

  // Platform-wide feed, newest first — the same six categories /activity
  // already covers per-address (organized, sponsorships, tickets, payouts
  // received, refunds), merged into one chronological stream instead of
  // split by address. `@types` filters the merged rows: a comma-wrapped list
  // such as ",sponsored,funds_released," or NULL for every type. `@event_id`
  // restricts them to one event, or NULL for every event.
  const feedUnionSql = `
    SELECT 'event_created' AS type, event_id AS eventId, organizer AS address,
           NULL AS amount, NULL AS ticketId,
           ledger, ledger_closed_at AS ledgerClosedAt, tx_hash AS txHash, id
      FROM event_created
    UNION ALL
    SELECT 'sponsored' AS type, event_id AS eventId, sponsor AS address,
           amount, NULL AS ticketId,
           ledger, ledger_closed_at AS ledgerClosedAt, tx_hash AS txHash, id
      FROM sponsored
    UNION ALL
    SELECT 'ticket_purchased' AS type, event_id AS eventId, buyer AS address,
           price AS amount, ticket_id AS ticketId,
           ledger, ledger_closed_at AS ledgerClosedAt, tx_hash AS txHash, id
      FROM ticket_purchased
    UNION ALL
    SELECT 'funds_released' AS type, event_id AS eventId, recipient AS address,
           amount, NULL AS ticketId,
           ledger, ledger_closed_at AS ledgerClosedAt, tx_hash AS txHash, id
      FROM funds_released
    UNION ALL
    SELECT 'ticket_refunded' AS type, event_id AS eventId, owner AS address,
           amount, ticket_id AS ticketId,
           ledger, ledger_closed_at AS ledgerClosedAt, tx_hash AS txHash, id
      FROM ticket_refunded
    UNION ALL
    SELECT 'sponsorship_refunded' AS type, event_id AS eventId, sponsor AS address,
           amount, NULL AS ticketId,
           ledger, ledger_closed_at AS ledgerClosedAt, tx_hash AS txHash, id
      FROM sponsorship_refunded
    UNION ALL
    SELECT 'ticket_transferred' AS type, event_id AS eventId, "to" AS address,
           NULL AS amount, ticket_id AS ticketId,
           ledger, ledger_closed_at AS ledgerClosedAt, tx_hash AS txHash, id
      FROM ticket_transferred
  `;
  const listRecentActivityStmt = db.prepare(`
    SELECT * FROM (${feedUnionSql})
     WHERE (@types IS NULL OR instr(@types, ',' || type || ',') > 0)
       AND (@event_id IS NULL OR eventId = @event_id)
    ORDER BY ledger DESC, id DESC LIMIT @limit OFFSET @offset
  `);
  const countFilteredActivityStmt = db.prepare(`
    SELECT COUNT(*) AS total FROM (${feedUnionSql})
     WHERE (@types IS NULL OR instr(@types, ',' || type || ',') > 0)
       AND (@event_id IS NULL OR eventId = @event_id)
  `);
  const countRecentActivityStmt = db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM event_created) +
      (SELECT COUNT(*) FROM sponsored) +
      (SELECT COUNT(*) FROM ticket_purchased) +
      (SELECT COUNT(*) FROM funds_released) +
      (SELECT COUNT(*) FROM ticket_refunded) +
      (SELECT COUNT(*) FROM sponsorship_refunded) +
      (SELECT COUNT(*) FROM ticket_transferred)
    AS total
  `);

  // A ticket's full transfer history, oldest first. Only the current owner is
  // on-chain; every earlier hop exists only as a ticket_transferred event.
  const listTicketTransfersStmt = db.prepare(`
    SELECT "from", "to", ledger, ledger_closed_at AS ledgerClosedAt, tx_hash AS txHash
      FROM ticket_transferred WHERE event_id = @event_id AND ticket_id = @ticket_id
    ORDER BY ledger ASC, id ASC
  `);

  const sumSponsoredStmt = db.prepare(`SELECT amount FROM sponsored`);
  const sumTicketSalesStmt = db.prepare(`SELECT price AS amount FROM ticket_purchased`);
  const sumReleasedStmt = db.prepare(`SELECT amount FROM funds_released`);
  const sumTicketRefundsStmt = db.prepare(`SELECT amount FROM ticket_refunded`);
  const sumSponsorshipRefundsStmt = db.prepare(`SELECT amount FROM sponsorship_refunded`);

  return {
    raw: db,

    getCursor(): { cursor: string; lastLedger: number } | null {
      const row = getCursorStmt.get() as { cursor: string; last_ledger: number } | undefined;
      return row ? { cursor: row.cursor, lastLedger: row.last_ledger } : null;
    },

    /**
     * Stores every recognised event in `events` and advances the cursor, all
     * in one transaction — a crash mid-page leaves the cursor exactly where
     * it was, so the next poll reprocesses that page from the start.
     * `INSERT OR IGNORE` makes that safe. Returns how many rows were newly
     * inserted (not re-seen) and how many events were of an unrecognised type.
     */
    applyPage(
      events: SorobanRpc.Api.EventResponse[],
      cursor: string,
      lastLedger: number
    ): { inserted: number; unknown: number } {
      let inserted = 0;
      let unknown = 0;

      const apply = db.transaction(() => {
        for (const event of events) {
          const decoded = decodeEvent(event);
          if (!decoded) {
            unknown++;
            continue;
          }
          const stmt = insertStatementFor(decoded);
          const result = stmt.run({
            id: event.id,
            ledger: event.ledger,
            ledger_closed_at: event.ledgerClosedAt,
            tx_hash: event.txHash,
            ...decoded.columns,
          });
          if (result.changes > 0) inserted++;
        }
        setCursorStmt.run({ cursor, last_ledger: lastLedger, updated_at: new Date().toISOString() });
      });
      apply();

      return { inserted, unknown };
    },

    listRefunds(eventId: number): RefundRow[] {
      return listRefundsStmt.all({ event_id: eventId }) as RefundRow[];
    },

    listOrganized(address: string, limit: number, offset: number): ActivityRow[] {
      return listOrganizedStmt.all({ address, limit, offset }) as ActivityRow[];
    },

    listSponsorshipsByAddress(address: string, limit: number, offset: number): ActivityRow[] {
      return listSponsorshipsStmt.all({ address, limit, offset }) as ActivityRow[];
    },

    listTicketsByAddress(address: string, limit: number, offset: number): ActivityRow[] {
      return listTicketsStmt.all({ address, limit, offset }) as ActivityRow[];
    },

    listPayoutsReceived(address: string, limit: number, offset: number): ActivityRow[] {
      return listPayoutsReceivedStmt.all({ address, limit, offset }) as ActivityRow[];
    },

    /**
     * Total payouts received by an address across every event, summed with
     * BigInt because amounts are TEXT to preserve i128 precision.
     */
    sumPayoutsReceived(address: string): string {
      return (listPayoutAmountsReceivedStmt.all({ address }) as { amount: string }[])
        .reduce((total, row) => total + BigInt(row.amount), 0n)
        .toString();
    },

    listRefundsByAddress(address: string, limit: number, offset: number): RefundActivityRow[] {
      return listRefundsByAddressStmt.all({ address, limit, offset }) as RefundActivityRow[];
    },

    listTicketTransfers(eventId: number, ticketId: number): TicketTransferRow[] {
      return listTicketTransfersStmt.all({ event_id: eventId, ticket_id: ticketId }) as TicketTransferRow[];
    },

    listRecentActivity(limit: number, offset: number, filter: FeedFilter = {}): FeedRow[] {
      return listRecentActivityStmt.all({ limit, offset, ...feedParams(filter) }) as FeedRow[];
    },

    countRecentActivity(filter: FeedFilter = {}): number {
      if (!filter.types?.length && filter.eventId === undefined) {
        return (countRecentActivityStmt.get() as { total: number }).total;
      }
      return (countFilteredActivityStmt.get(feedParams(filter)) as { total: number }).total;
    },

    /**
     * Platform-wide totals, summed in JS with BigInt rather than SQL's SUM()
     * -- amounts are stored as TEXT precisely because i128 can exceed what
     * SQLite's own numeric types (53-bit-precision REAL) can add correctly.
     */
    platformTotals(): {
      totalSponsored: string;
      totalTicketSales: string;
      totalReleased: string;
      totalRefunded: string;
    } {
      const sum = (stmt: Database.Statement) =>
        (stmt.all() as { amount: string }[])
          .reduce((total, row) => total + BigInt(row.amount), 0n)
          .toString();

      return {
        totalSponsored: sum(sumSponsoredStmt),
        totalTicketSales: sum(sumTicketSalesStmt),
        totalReleased: sum(sumReleasedStmt),
        totalRefunded: (
          BigInt(sum(sumTicketRefundsStmt)) + BigInt(sum(sumSponsorshipRefundsStmt))
        ).toString(),
      };
    },

    close() {
      db.close();
    },
  };
}
