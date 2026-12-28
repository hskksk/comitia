import { desc, eq } from "drizzle-orm";
import { proposals, proposalVersions } from "../db/schema.js";
import type { Db, DbClient } from "../db/test-setup.js";
import { recordEvent } from "./events.js";
import { GateViolation } from "./errors.js";
import { getParticipant, getThreadRow } from "./helpers.js";
import {
  advanceThreadAttention,
  applyAgentThreadSubscriptionOnWrite,
  assertChatTurn,
  runThreadAttentionTransaction,
} from "./thread-attention.js";

/**
 * 提案と第 1 版は必ず揃って生まれる。
 * 途中で落ちて「版を持たない提案行」が残ると、人間のスレッド画面が 500 になるため
 * （listThreadProposals）、2 本の insert とイベント記録を 1 トランザクションにまとめる。
 */
export async function addProposal(
  db: DbClient,
  input: {
    threadId: string;
    authorId: string;
    content: string;
    eventCause?: "project_created";
    threadAttention?: {
      sessionId: string;
      runId: string;
    };
  },
) {
  const author = await getParticipant(db as Db, input.authorId);
  if (author.kind === "agent" && input.threadAttention) {
    return runThreadAttentionTransaction(db as Db, async (tx) => {
      const ta = input.threadAttention!;
      await advanceThreadAttention(tx, {
        sessionId: ta.sessionId,
        participantId: input.authorId,
        now: new Date(),
        runId: ta.runId,
        created: false,
      });
      await assertChatTurn(tx, {
        participantId: input.authorId,
        threadId: input.threadId,
        runId: ta.runId,
      });
      const result = await addProposalInTx(tx, input);
      const thread = await getThreadRow(tx, input.threadId);
      await applyAgentThreadSubscriptionOnWrite(tx, {
        projectId: thread.projectId,
        threadId: input.threadId,
        participantId: input.authorId,
        runId: ta.runId,
        mode: "chat_turn",
      });
      return result;
    });
  }

  return db.transaction(async (tx) => addProposalInTx(tx, input));
}

async function addProposalInTx(
  db: Db,
  input: {
    threadId: string;
    authorId: string;
    content: string;
    eventCause?: "project_created";
  },
) {
  const thread = await getThreadRow(db, input.threadId);
  if (thread.type === "brainstorm") {
    throw new GateViolation("ブレストスレッドには提案を出せません");
  }

  const existing = await db
    .select({ number: proposals.number })
    .from(proposals)
    .where(eq(proposals.threadId, input.threadId))
    .orderBy(desc(proposals.number))
    .limit(1);

  const nextNumber = (existing[0]?.number ?? 0) + 1;

  const [proposal] = await db
    .insert(proposals)
    .values({
      threadId: input.threadId,
      number: nextNumber,
      authorParticipantId: input.authorId,
    })
    .returning();

  const [version] = await db
    .insert(proposalVersions)
    .values({
      proposalId: proposal!.id,
      versionNumber: 1,
      content: input.content,
    })
    .returning();

  await recordEvent(db, {
    projectId: thread.projectId,
    threadId: input.threadId,
    actorParticipantId: input.authorId,
    kind: "proposal_added",
    payload: {
      proposalId: proposal!.id,
      proposalVersionId: version!.id,
      number: nextNumber,
      ...(input.eventCause ? { cause: input.eventCause } : {}),
    },
  });

  return { proposal: proposal!, version: version! };
}

export async function addProposalVersion(
  db: Db,
  input: {
    proposalId: string;
    authorId: string;
    content: string;
  },
) {
  const [proposal] = await db
    .select()
    .from(proposals)
    .where(eq(proposals.id, input.proposalId));
  if (!proposal) {
    throw new GateViolation("提案が見つかりません");
  }

  const thread = await getThreadRow(db, proposal.threadId);

  const existing = await db
    .select({ versionNumber: proposalVersions.versionNumber })
    .from(proposalVersions)
    .where(eq(proposalVersions.proposalId, input.proposalId))
    .orderBy(desc(proposalVersions.versionNumber))
    .limit(1);

  const nextVersion = (existing[0]?.versionNumber ?? 0) + 1;

  const [version] = await db
    .insert(proposalVersions)
    .values({
      proposalId: input.proposalId,
      versionNumber: nextVersion,
      content: input.content,
    })
    .returning();

  await recordEvent(db, {
    projectId: thread.projectId,
    threadId: proposal.threadId,
    actorParticipantId: input.authorId,
    kind: "proposal_version_added",
    payload: {
      proposalId: input.proposalId,
      proposalVersionId: version!.id,
      versionNumber: nextVersion,
    },
  });

  return version!;
}
