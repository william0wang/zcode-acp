import { realpathSync } from "node:fs";
import path from "node:path";

import { RequestError } from "@agentclientprotocol/sdk/unstable";

import { readArchiveFlags } from "../archive-store.js";
import type { BridgeHistoryPage, SessionListQuery } from "../remote/bridge-target.js";
import { UPSTREAM_CALL_TIMEOUT_MS, type UpstreamError, type UpstreamHandle } from "./upstream.js";

const ACP_PAGE_SIZE = 50;
const MAX_ENGINE_PAGES = 1_000;
const MAX_ENGINE_ROWS = 50_000;
const MAX_LISTING_TEXT_BYTES = 64 * 1024 * 1024;
const MAX_IN_FLIGHT_TEXT_CHARS = 32 * 1024 * 1024;
const LIST_RETENTION_MS = 60_000;

interface SessionInfo {
  sessionId: string;
  cwd: string;
  title?: string;
  updatedAt?: string;
}

interface ListedSession extends SessionInfo {
  activityTime: number;
}

interface SessionOrders {
  acp: readonly ListedSession[];
  history: readonly ListedSession[];
}

interface Listing {
  upstream: UpstreamHandle;
  walkSequence: number;
  orders: Promise<SessionOrders>;
  interrupt?: (error: RequestError) => void;
  expiresAt?: number;
  expiryTimer?: ReturnType<typeof setTimeout>;
}

function supersededList(): RequestError {
  return new RequestError(-32603, "session list was superseded by a newer read or session change");
}

function listOffset(cursor: string | null | undefined): number {
  if (cursor === null || cursor === undefined) return 0;
  const match = /^offset_(\d+)$/.exec(cursor);
  const offset = Number(match?.[1]);
  if (!Number.isSafeInteger(offset)) throw new RequestError(-32602, "invalid session/list cursor");
  return offset;
}

function ordinal(a: string | undefined, b: string | undefined): number {
  if (a === b) return 0;
  return a === undefined || (b !== undefined && a < b) ? -1 : 1;
}

/** On a repeated id, prefer newer metadata and break all remaining ties in a fixed order. */
function compareMetadata(a: ListedSession, b: ListedSession): number {
  return (
    a.activityTime - b.activityTime ||
    ordinal(a.title, b.title) ||
    ordinal(a.cwd, b.cwd) ||
    ordinal(a.updatedAt, b.updatedAt)
  );
}

function asObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Some engines ignore the requested cwd. A missing row cwd trusts their own filter. */
function rowInWorkspace(cwd: string, workspace: string): boolean {
  const row = path.resolve(cwd);
  const own = path.resolve(workspace);
  if (row === own) return true;
  try {
    return realpathSync(row) === realpathSync(own);
  } catch {
    return false;
  }
}

function sessionInfo({ activityTime: _activityTime, ...info }: ListedSession): SessionInfo {
  return info;
}

function metadataBytes(row: ListedSession): number {
  return (
    2 *
    (row.sessionId.length +
      row.cwd.length +
      (row.title?.length ?? 0) +
      (row.updatedAt?.length ?? 0))
  );
}

/** One completed listing per relay. First pages refresh it and overlapping readers share the walk. */
export class RelaySessionList {
  private listing?: Listing;
  private walkSequence = 0;

  constructor(
    private readonly workspace: string,
    private readonly getUpstream: () => UpstreamHandle | null,
    private readonly toRequestError: (error: UpstreamError) => RequestError,
    private readonly rememberSessions: (
      sessions: readonly SessionInfo[],
      walkSequence: number,
    ) => void,
  ) {}

  get lastStartedWalk(): number {
    return this.walkSequence;
  }

  invalidate(error?: RequestError): void {
    const listing = this.listing;
    this.listing = undefined;
    clearTimeout(listing?.expiryTimer);
    listing?.interrupt?.(error ?? supersededList());
  }

  listAcp(
    cursor: string | null | undefined,
    archiveFilter: string | null | undefined,
    backendKind: string,
    retired: ReadonlySet<string>,
  ): Promise<{ sessions: Array<SessionInfo & { archived: boolean }>; nextCursor?: string }> {
    const offset = listOffset(cursor);
    return this.read(offset > 0, ({ acp }) => {
      const isArchived = readArchiveFlags(backendKind);
      const matching = acp.filter(({ sessionId }) => {
        const archived = isArchived(sessionId);
        if (!archived && retired.has(sessionId)) return false;
        if (archiveFilter === "include") return true;
        return archiveFilter === "only" ? archived : !archived;
      });
      const end = offset + ACP_PAGE_SIZE;
      return {
        sessions: matching.slice(offset, end).map((row) => ({
          ...sessionInfo(row),
          archived: isArchived(row.sessionId),
        })),
        ...(end < matching.length ? { nextCursor: `offset_${end}` } : {}),
      };
    });
  }

  listHistory(
    { limit, before, beforeId }: SessionListQuery,
    backendKind: string,
    live: ReadonlySet<string>,
  ): Promise<BridgeHistoryPage> {
    return this.read(before !== undefined, ({ history }) => {
      // Closed conversations remain in history, where a person can reopen them.
      const matching = history.filter(({ sessionId, activityTime }) => {
        if (live.has(sessionId)) return false;
        if (before === undefined) return true;
        return (
          activityTime < before ||
          (activityTime === before && beforeId !== undefined && sessionId < beforeId)
        );
      });
      const page = matching.slice(0, limit);
      const last = page.at(-1);
      const isArchived = readArchiveFlags(backendKind);
      return {
        sessions: page.map((row) => ({
          ...sessionInfo(row),
          archived: isArchived(row.sessionId),
          live: false,
          running: false,
        })),
        nextCursor:
          matching.length > limit && last
            ? { before: last.activityTime, beforeId: last.sessionId }
            : null,
      };
    });
  }

  private async read<T>(continuation: boolean, select: (orders: SessionOrders) => T): Promise<T> {
    const upstream = this.getUpstream();
    if (!upstream) return select({ acp: [], history: [] });

    let listing = this.listing;
    if (
      listing?.upstream !== upstream ||
      (listing.expiresAt !== undefined && (!continuation || performance.now() >= listing.expiresAt))
    ) {
      this.invalidate();
      let interrupt!: (error: RequestError) => void;
      const interrupted = new Promise<RequestError>((resolve) => {
        interrupt = resolve;
      });
      const fresh: Listing = {
        upstream,
        walkSequence: ++this.walkSequence,
        interrupt,
        orders: this.collect(upstream, interrupted, () => this.requireCurrent(fresh)),
      };
      this.listing = listing = fresh;
    }

    let orders: SessionOrders;
    try {
      orders = await listing.orders;
      this.requireCurrent(listing);
    } catch (error) {
      if (this.listing === listing) this.invalidate();
      throw error;
    }
    // Publish and shape the answer in the same synchronous step as the current-walk check.
    if (listing.expiresAt === undefined) {
      this.rememberSessions(orders.acp, listing.walkSequence);
      listing.interrupt = undefined;
      listing.expiresAt = performance.now() + LIST_RETENTION_MS;
      listing.expiryTimer = setTimeout(() => {
        if (this.listing === listing) this.invalidate();
      }, LIST_RETENTION_MS);
      listing.expiryTimer.unref();
    }
    return select(orders);
  }

  private requireCurrent(listing: Listing): void {
    // getUpstream preserves the relay's usual error if the agent died.
    if (this.getUpstream() !== listing.upstream || this.listing !== listing) {
      throw supersededList();
    }
  }

  private async collect(
    upstream: UpstreamHandle,
    interrupted: Promise<RequestError>,
    requireCurrent: () => void,
  ): Promise<SessionOrders> {
    const deadline = performance.now() + UPSTREAM_CALL_TIMEOUT_MS;
    const remainingTime = () => {
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new RequestError(-32603, "upstream session/list deadline exceeded");
      return remaining;
    };
    const rows = new Map<string, ListedSession>();
    const seenCursors = new Set<string>();
    const workspaceMatches = new Map<string, boolean>();
    let inFlightChars = 0;
    const countRetainedKey = (key: string) => {
      inFlightChars += key.length;
      if (inFlightChars > MAX_IN_FLIGHT_TEXT_CHARS) {
        throw new RequestError(
          -32603,
          "upstream session/list exceeded the in-flight metadata size limit",
        );
      }
    };
    let cursor: string | undefined;
    let rowCount = 0;
    let textBytes = 0;

    for (let page = 0; page < MAX_ENGINE_PAGES; page++) {
      // The transport still drains the RPC, but a superseded walk releases its rows immediately.
      const result = await Promise.race([
        upstream.call(
          "session/list",
          { cwd: this.workspace, ...(cursor !== undefined ? { cursor } : {}) },
          Math.ceil(remainingTime()),
        ),
        interrupted,
      ]);
      if (result instanceof RequestError) throw result;
      if (!result.ok) throw this.toRequestError(result.error);
      requireCurrent();

      const { sessions, nextCursor } = asObject(result.result);
      const finished = nextCursor === null || nextCursor === undefined;
      if (!Array.isArray(sessions) || (!finished && typeof nextCursor !== "string")) {
        throw new RequestError(-32603, "malformed upstream session/list page");
      }
      rowCount += sessions.length;
      if (rowCount > MAX_ENGINE_ROWS) {
        throw new RequestError(-32603, "upstream session/list exceeded the row limit");
      }
      if (!finished) {
        if (seenCursors.has(nextCursor)) {
          throw new RequestError(-32603, "upstream session/list repeated a continuation cursor");
        }
        countRetainedKey(nextCursor);
      }

      remainingTime();
      for (const entry of sessions) {
        const { sessionId, cwd, title, updatedAt } = asObject(entry);
        if (typeof sessionId !== "string" || !sessionId) continue;
        const rowCwd = (typeof cwd === "string" && cwd) || this.workspace;
        let matches = workspaceMatches.get(rowCwd);
        if (matches === undefined) {
          countRetainedKey(rowCwd);
          matches = rowInWorkspace(rowCwd, this.workspace);
          workspaceMatches.set(rowCwd, matches);
          remainingTime();
        }
        if (!matches) continue;

        const row: ListedSession = {
          sessionId,
          cwd: rowCwd,
          ...(typeof title === "string" && title ? { title } : {}),
          ...(typeof updatedAt === "string" ? { updatedAt } : {}),
          activityTime: typeof updatedAt === "string" ? Date.parse(updatedAt) || 0 : 0,
        };
        const previous = rows.get(sessionId);
        if (!previous || compareMetadata(row, previous) > 0) {
          textBytes += metadataBytes(row) - (previous ? metadataBytes(previous) : 0);
          if (textBytes > MAX_LISTING_TEXT_BYTES) {
            throw new RequestError(
              -32603,
              "upstream session/list exceeded the listing metadata size limit",
            );
          }
          rows.set(sessionId, row);
        }
      }
      remainingTime();
      if (finished) {
        const acp = [...rows.values()];
        const history = [...acp];
        acp.sort((a, b) => b.activityTime - a.activityTime || ordinal(a.sessionId, b.sessionId));
        history.sort(
          (a, b) => b.activityTime - a.activityTime || ordinal(b.sessionId, a.sessionId),
        );
        remainingTime();
        return { acp, history };
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    throw new RequestError(-32603, "upstream session/list exceeded the page limit");
  }
}
