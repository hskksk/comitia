import { and, eq, gt, inArray, lt, sql } from "drizzle-orm";
import type { PostType } from "@comitia/shared";
import {
  events,
  proposals,
  proposalVersions,
  sessions,
  threads,
  threadSubscriptions,
} from "../db/schema.js";
import type { Db, DbClient } from "../db/test-setup.js";
import { GateViolation } from "./errors.js";
import { getParticipant, getProject } from "./helpers.js";

export const THREAD_ATTENTION_WAITING_PREFIX = "thread_attention_waiting:";
export const THREAD_ATTENTION_CLOSED_PREFIX = "thread_attention_closed:";
export const THREAD_ATTENTION_TURN_OPEN_PREFIX = "thread_attention_turn_open:";

const WAITING_MESSAGE = `${THREAD_ATTENTION_WAITING_PREFIX} このスレは購読済みで、手番を閉じたあとに動きがありません。動きは次のスナップショットのブリーフィングに出ます。書くことが無ければ ack_thread で見送ってください。`;
const CLOSED_MESSAGE = `${THREAD_ATTENTION_CLOSED_PREFIX} このスレッドは完了・不採用・アーカイブ済みで、雑談の再投稿はできません。`;
const TURN_OPEN_MESSAGE = `${THREAD_ATTENTION_TURN_OPEN_PREFIX} 雑談の手番が開いているあいだは見送れません。`;

export const CHAT_TURN_POST_TYPES: PostType[] = [
  "position",
  "synthesis",
  "question",
  "proposal",
  "report",
  "comment",
];

function utcDayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function runInTransaction<T>(db: Db, fn: (tx: Db) => Promise<T>): Promise<T> {
  if (typeof (db as DbClient).transaction === "function") {
    return (db as DbClient).transaction((tx) => fn(tx));
  }
  return fn(db);
}

export function isChatTurnGatedPostType(type: PostType): boolean {
  return CHAT_TURN_POST_TYPES.includes(type);
}

type EventRow = {
  kind: string;
  actorParticipantId: string | null;
  threadId: string | null;
  payload: unknown;
  createdAt: Date;
};

export function isMovementForViewer(
  event: EventRow,
  viewerParticipantId: string,
): boolean {
  if (!event.threadId) {
    return false;
  }
  if (event.actorParticipantId === viewerParticipantId) {
    return false;
  }

  const payload =
    event.payload && typeof event.payload === "object"
      ? (event.payload as Record<string, unknown>)
      : {};

  switch (event.kind) {
    case "post_added": {
      const type = payload.type;
      if (type === "approval") {
        return false;
      }
      if (type === "report" && payload.cause === "work_claimed") {
        return false;
      }
      return (
        type === "position" ||
        type === "synthesis" ||
        type === "question" ||
        type === "objection" ||
        type === "proposal" ||
        type === "report" ||
        type === "comment"
      );
    }
    case "proposal_added":
    case "proposal_version_added":
    case "proposal_archived":
    case "candidate_selected":
    case "state_changed":
    case "thread_declaration":
    case "objection_resolved":
    case "work_claimed":
    case "work_released":
    case "pull_request_linked":
    case "thread_archived":
      return true;
    case "agreement_recorded":
    case "agreement_superseded":
      return true;
    case "pull_request_synced":
      return true;
    case "thread_created":
      return false;
    default:
      return false;
  }
}

export async function countBatchMovements(
  db: Db,
  input: {
    participantId: string;
    threadId: string;
    attentionAsOf: Date;
    turnClosedAt: Date | null;
    ackedThrough: Date | null;
    turnOpenRunId: string | null;
  },
): Promise<number> {
  if (input.turnOpenRunId) {
    return 0;
  }

  const lowerBound = input.turnClosedAt ?? new Date(0);
  const ackBound = input.ackedThrough;

  const rows = await db
    .select({
      kind: events.kind,
      actorParticipantId: events.actorParticipantId,
      threadId: events.threadId,
      payload: events.payload,
      createdAt: events.createdAt,
    })
    .from(events)
    .where(
      and(
        eq(events.threadId, input.threadId),
        gt(events.createdAt, lowerBound),
        lt(events.createdAt, input.attentionAsOf),
        ackBound ? gt(events.createdAt, ackBound) : sql`true`,
      ),
    );

  return rows.filter((row) =>
    isMovementForViewer(row, input.participantId),
  ).length;
}

function followupAllowsGate(
  sub: typeof threadSubscriptions.$inferSelect,
  attentionAsOf: Date,
): boolean {
  if (sub.followup !== "available" || !sub.createdSessionStartedAt) {
    return false;
  }
  return (
    utcDayKey(attentionAsOf) >
    utcDayKey(sub.createdSessionStartedAt)
  );
}

export async function advanceThreadAttention(
  db: Db,
  input: {
    sessionId: string;
    participantId: string;
    now: Date;
    runId: string;
    created: boolean;
  },
): Promise<void> {
  const [session] = await db
    .select()
    .from(sessions)
    .where(eq(sessions.id, input.sessionId));
  if (!session || session.participantId !== input.participantId) {
    return;
  }

  let nextAttention: Date | null = session.attentionAsOf;
  if (input.created) {
    nextAttention = session.startedAt;
  } else if (
    !session.attentionAsOf ||
    utcDayKey(input.now) > utcDayKey(session.attentionAsOf)
  ) {
    nextAttention = input.now;
  }

  if (
    nextAttention &&
    (!session.attentionAsOf ||
      nextAttention.getTime() !== session.attentionAsOf.getTime())
  ) {
    await db
      .update(sessions)
      .set({ attentionAsOf: nextAttention })
      .where(eq(sessions.id, input.sessionId));
  }

  const attentionAsOf = nextAttention ?? session.attentionAsOf ?? input.now;

  const openRows = await db
    .select()
    .from(threadSubscriptions)
    .where(
      and(
        eq(threadSubscriptions.participantId, input.participantId),
        sql`${threadSubscriptions.turnOpenRunId} is not null`,
        sql`${threadSubscriptions.turnOpenRunId} <> ${input.runId}`,
      ),
    );

  for (const row of openRows) {
    const updates: Partial<typeof threadSubscriptions.$inferInsert> = {
      turnClosedAt: row.turnEpochAt ?? attentionAsOf,
      turnOpenRunId: null,
      turnEpochAt: null,
      updatedAt: input.now,
    };
    if (
      row.followup === "none" &&
      row.createdSessionStartedAt !== null
    ) {
      updates.followup = "available";
    }
    await db
      .update(threadSubscriptions)
      .set(updates)
      .where(eq(threadSubscriptions.id, row.id));
  }
}

export async function assertChatTurn(
  db: Db,
  input: { participantId: string; threadId: string; runId: string },
): Promise<void> {
  const [session] = await db
    .select()
    .from(sessions)
    .where(
      and(
        eq(sessions.participantId, input.participantId),
        sql`${sessions.endedAt} is null`,
      ),
    )
    .limit(1);
  const attentionAsOf = session?.attentionAsOf ?? session?.startedAt;
  if (!attentionAsOf) {
    throw new GateViolation(WAITING_MESSAGE);
  }

  const [sub] = await db
    .select()
    .from(threadSubscriptions)
    .where(
      and(
        eq(threadSubscriptions.participantId, input.participantId),
        eq(threadSubscriptions.threadId, input.threadId),
      ),
    );

  if (!sub || sub.status === "unsubscribed") {
    return;
  }

  if (sub.status === "closed") {
    throw new GateViolation(CLOSED_MESSAGE);
  }

  if (sub.turnOpenRunId === input.runId) {
    return;
  }

  const unread = await countBatchMovements(db, {
    participantId: input.participantId,
    threadId: input.threadId,
    attentionAsOf,
    turnClosedAt: sub.turnClosedAt,
    ackedThrough: sub.ackedThrough,
    turnOpenRunId: sub.turnOpenRunId,
  });

  if (unread > 0) {
    return;
  }

  if (followupAllowsGate(sub, attentionAsOf)) {
    return;
  }

  throw new GateViolation(WAITING_MESSAGE);
}

async function getOpenSessionAttentionAsOf(
  db: Db,
  participantId: string,
): Promise<Date> {
  const [session] = await db
    .select()
    .from(sessions)
    .where(
      and(
        eq(sessions.participantId, participantId),
        sql`${sessions.endedAt} is null`,
      ),
    )
    .limit(1);
  if (session?.attentionAsOf) {
    return session.attentionAsOf;
  }
  if (session?.startedAt) {
    return session.startedAt;
  }
  return new Date();
}

export async function applyAgentThreadSubscriptionOnWrite(
  db: Db,
  input: {
    projectId: string;
    threadId: string;
    participantId: string;
    runId: string;
    mode: "chat_turn" | "subscribe_closed_turn";
    sessionStartedAt?: Date | null;
    isThreadCreator?: boolean;
  },
): Promise<void> {
  const attentionAsOf = await getOpenSessionAttentionAsOf(
    db,
    input.participantId,
  );
  const now = new Date();

  const [existing] = await db
    .select()
    .from(threadSubscriptions)
    .where(
      and(
        eq(threadSubscriptions.participantId, input.participantId),
        eq(threadSubscriptions.threadId, input.threadId),
      ),
    );

  if (existing?.status === "closed") {
    return;
  }

  if (input.mode === "chat_turn") {
    const baseValues = {
      projectId: input.projectId,
      threadId: input.threadId,
      participantId: input.participantId,
      status: "active" as const,
      updatedAt: now,
    };

    if (!existing) {
      await db.insert(threadSubscriptions).values({
        ...baseValues,
        turnOpenRunId: input.runId,
        turnEpochAt: attentionAsOf,
        turnClosedAt: null,
        createdSessionStartedAt: input.isThreadCreator
          ? (input.sessionStartedAt ?? null)
          : null,
        followup: "none",
      });
      return;
    }

    const updates: Partial<typeof threadSubscriptions.$inferInsert> = {
      ...baseValues,
      status: "active",
    };

    if (existing.turnOpenRunId !== input.runId) {
      updates.turnOpenRunId = input.runId;
      updates.turnEpochAt = existing.turnEpochAt ?? attentionAsOf;
      updates.turnClosedAt = null;
    }

    if (
      existing.followup === "available" &&
      followupAllowsGate(existing, attentionAsOf)
    ) {
      updates.followup = "used";
    }

    await db
      .update(threadSubscriptions)
      .set(updates)
      .where(eq(threadSubscriptions.id, existing.id));
    return;
  }

  // subscribe without opening chat turn
  if (!existing) {
    await db.insert(threadSubscriptions).values({
      projectId: input.projectId,
      threadId: input.threadId,
      participantId: input.participantId,
      status: "active",
      turnClosedAt: attentionAsOf,
      turnOpenRunId: null,
      turnEpochAt: null,
      followup: "none",
      createdSessionStartedAt: input.isThreadCreator
        ? (input.sessionStartedAt ?? null)
        : null,
      updatedAt: now,
    });
    return;
  }

  await db
    .update(threadSubscriptions)
    .set({
      status: "active",
      turnClosedAt: attentionAsOf,
      turnOpenRunId: null,
      turnEpochAt: null,
      updatedAt: now,
    })
    .where(eq(threadSubscriptions.id, existing.id));
}

export async function openSubscriptionForCreatedThread(
  db: Db,
  input: {
    projectId: string;
    threadId: string;
    participantId: string;
    runId: string;
    sessionStartedAt: Date;
  },
): Promise<void> {
  const author = await getParticipant(db, input.participantId);
  if (author.kind !== "agent") {
    return;
  }

  await applyAgentThreadSubscriptionOnWrite(db, {
    projectId: input.projectId,
    threadId: input.threadId,
    participantId: input.participantId,
    runId: input.runId,
    mode: "chat_turn",
    sessionStartedAt: input.sessionStartedAt,
    isThreadCreator: true,
  });
}

export async function closeThreadSubscriptions(
  db: Db,
  input: { threadId: string },
): Promise<void> {
  await db
    .update(threadSubscriptions)
    .set({
      status: "closed",
      turnOpenRunId: null,
      turnEpochAt: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(threadSubscriptions.threadId, input.threadId),
        inArray(threadSubscriptions.status, ["active", "unsubscribed"]),
      ),
    );
}

export async function ackThreadSubscription(
  db: Db,
  input: {
    participantId: string;
    threadId: string;
    sessionId: string;
  },
): Promise<void> {
  const [session] = await db
    .select()
    .from(sessions)
    .where(eq(sessions.id, input.sessionId));
  const attentionAsOf =
    session?.attentionAsOf ?? session?.startedAt ?? new Date();

  const [sub] = await db
    .select()
    .from(threadSubscriptions)
    .where(
      and(
        eq(threadSubscriptions.participantId, input.participantId),
        eq(threadSubscriptions.threadId, input.threadId),
      ),
    );

  if (!sub || sub.status !== "active") {
    throw new GateViolation("購読が見つかりません");
  }

  if (sub.turnOpenRunId) {
    throw new GateViolation(TURN_OPEN_MESSAGE);
  }

  await db
    .update(threadSubscriptions)
    .set({
      ackedThrough: attentionAsOf,
      updatedAt: new Date(),
    })
    .where(eq(threadSubscriptions.id, sub.id));
}

export async function unsubscribeThreadSubscription(
  db: Db,
  input: { participantId: string; threadId: string },
): Promise<void> {
  const [sub] = await db
    .select()
    .from(threadSubscriptions)
    .where(
      and(
        eq(threadSubscriptions.participantId, input.participantId),
        eq(threadSubscriptions.threadId, input.threadId),
      ),
    );

  if (!sub) {
    throw new GateViolation("購読が見つかりません");
  }

  if (sub.status === "closed") {
    return;
  }

  await db
    .update(threadSubscriptions)
    .set({
      status: "unsubscribed",
      turnOpenRunId: null,
      turnEpochAt: null,
      followup: "used",
      updatedAt: new Date(),
    })
    .where(eq(threadSubscriptions.id, sub.id));
}

export type ThreadAttentionSliceItem = {
  thread_id: string;
  title: string;
  attention: "actionable" | "waiting";
  unread: number;
  followup?: "available";
  owner_action?: "may_declare";
};

function mayShowOwnerDeclare(input: {
  thread: typeof threads.$inferSelect;
  participantId: string;
  projectOwnerParticipantId: string;
  hasProposalVersion: boolean;
}): boolean {
  const { thread, participantId, projectOwnerParticipantId, hasProposalVersion } =
    input;
  const isThreadOwner = thread.ownerParticipantId === participantId;
  const isProjectOwner = projectOwnerParticipantId === participantId;
  const discussing = thread.state === "discussing";
  const awaiting = thread.state === "awaiting_decision";
  const isTimed =
    thread.consensusType === "unanimous" ||
    thread.consensusType === "no_objection" ||
    thread.consensusType === "silence";

  if ((isThreadOwner || isProjectOwner) && (discussing || awaiting)) {
    return true;
  }

  if (isThreadOwner && thread.awaitingEnteredAt) {
    return true;
  }

  if (isThreadOwner && discussing && thread.candidateProposalVersionId) {
    if (thread.consensusType === "rough" || thread.consensusType === "owner_decision") {
      return true;
    }
  }

  if ((isThreadOwner || isProjectOwner) && discussing && hasProposalVersion) {
    return true;
  }

  if ((isThreadOwner || isProjectOwner) && isTimed && awaiting && hasProposalVersion) {
    return true;
  }

  return false;
}

async function loadThreadsWithProposalVersions(
  db: Db,
  threadIds: string[],
): Promise<Set<string>> {
  if (threadIds.length === 0) {
    return new Set();
  }
  const rows = await db
    .select({ threadId: proposals.threadId })
    .from(proposalVersions)
    .innerJoin(proposals, eq(proposalVersions.proposalId, proposals.id))
    .where(inArray(proposals.threadId, threadIds));
  return new Set(rows.map((row) => row.threadId));
}

export async function listThreadAttention(
  db: Db,
  input: { participantId: string; projectId: string; runId: string },
): Promise<ThreadAttentionSliceItem[]> {
  const [session] = await db
    .select()
    .from(sessions)
    .where(
      and(
        eq(sessions.participantId, input.participantId),
        sql`${sessions.endedAt} is null`,
      ),
    )
    .limit(1);
  const attentionAsOf =
    session?.attentionAsOf ?? session?.startedAt ?? new Date();

  const subs = await db
    .select()
    .from(threadSubscriptions)
    .where(
      and(
        eq(threadSubscriptions.participantId, input.participantId),
        eq(threadSubscriptions.projectId, input.projectId),
        eq(threadSubscriptions.status, "active"),
      ),
    );

  if (subs.length === 0) {
    return [];
  }

  const threadIds = subs.map((sub) => sub.threadId);
  const threadRows = await db
    .select()
    .from(threads)
    .where(inArray(threads.id, threadIds));
  const threadById = new Map(threadRows.map((row) => [row.id, row]));
  const project = await getProject(db, input.projectId);
  const threadsWithVersions = await loadThreadsWithProposalVersions(db, threadIds);

  const items: ThreadAttentionSliceItem[] = [];

  for (const sub of subs) {
    if (sub.turnOpenRunId === input.runId) {
      continue;
    }

    const thread = threadById.get(sub.threadId);
    if (!thread || thread.archivedAt) {
      continue;
    }

    const unread = await countBatchMovements(db, {
      participantId: input.participantId,
      threadId: sub.threadId,
      attentionAsOf,
      turnClosedAt: sub.turnClosedAt,
      ackedThrough: sub.ackedThrough,
      turnOpenRunId: sub.turnOpenRunId,
    });

    if (thread.state === "decided" && unread === 0) {
      continue;
    }

    const openDiscussion =
      thread.state === "discussing" || thread.state === "awaiting_decision";

    if (unread > 0) {
      const item: ThreadAttentionSliceItem = {
        thread_id: thread.id,
        title: thread.title,
        attention: "actionable",
        unread,
      };
      if (followupAllowsGate(sub, attentionAsOf)) {
        item.followup = "available";
      }
      if (
        mayShowOwnerDeclare({
          thread,
          participantId: input.participantId,
          projectOwnerParticipantId: project.ownerParticipantId,
          hasProposalVersion: threadsWithVersions.has(thread.id),
        })
      ) {
        item.owner_action = "may_declare";
      }
      items.push(item);
      continue;
    }

    if (!openDiscussion) {
      continue;
    }

    const item: ThreadAttentionSliceItem = {
      thread_id: thread.id,
      title: thread.title,
      attention: "waiting",
      unread: 0,
    };
    if (followupAllowsGate(sub, attentionAsOf)) {
      item.followup = "available";
    }
    if (
      mayShowOwnerDeclare({
        thread,
        participantId: input.participantId,
        projectOwnerParticipantId: project.ownerParticipantId,
        hasProposalVersion: threadsWithVersions.has(thread.id),
      })
    ) {
      item.owner_action = "may_declare";
    }
    items.push(item);
  }

  items.sort((a, b) => a.title.localeCompare(b.title, "ja"));
  return items;
}

export { runInTransaction as runThreadAttentionTransaction };