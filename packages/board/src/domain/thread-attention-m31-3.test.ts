import "../test/helpers.js";
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { getToolCost } from "@comitia/shared";
import { db } from "../test/helpers.js";
import { posts, sessions, threadSubscriptions, threads } from "../db/schema.js";
import { createBoardMcpServer } from "../mcp/create-server.js";
import { registerParticipant } from "./participants.js";
import { createProject } from "./projects.js";
import { adoptDefaultFounding } from "./founding.js";
import { addMembership } from "./memberships.js";
import { createThread } from "./threads.js";
import { getRemainingBudget } from "./activity.js";
import { openOrGetSession } from "./sessions.js";
import { THREAD_ATTENTION_TURN_OPEN_PREFIX } from "./thread-attention.js";

describe("M31-3 thread_attention briefing and MCP tools", () => {
  function parseJsonContent(result: { content: Array<{ text: string }> }) {
    const text = result.content[0]?.text ?? "{}";
    return JSON.parse(text) as Record<string, unknown>;
  }

  async function twoAgents() {
    const owner = await registerParticipant(db, {
      kind: "human",
      displayName: "オーナー",
    });
    const agentA = await registerParticipant(db, {
      kind: "agent",
      displayName: "エージェントA",
      ownerParticipantId: owner.id,
      engine: "fake",
    });
    const agentB = await registerParticipant(db, {
      kind: "agent",
      displayName: "エージェントB",
      ownerParticipantId: owner.id,
      engine: "fake",
    });
    const project = await createProject(db, {
      name: "proj",
      ownerParticipantId: owner.id,
    });
    await adoptDefaultFounding(db, { projectId: project.id, ownerId: owner.id });
    await addMembership(db, {
      projectId: project.id,
      participantId: agentA.id,
      actorId: owner.id,
    });
    await addMembership(db, {
      projectId: project.id,
      participantId: agentB.id,
      actorId: owner.id,
    });
    return { owner, agentA, agentB, project };
  }

  it("briefing separates actionable and waiting, keeps open_threads, hides decided with empty batch", async () => {
    const { owner, agentA, agentB, project } = await twoAgents();
    const thread = await createThread(db, {
      projectId: project.id,
      ownerId: owner.id,
      type: "consultation",
      title: "相談スレ",
      trigger: "きっかけ",
      duplicateSearchQuery: "q",
      conflictCitationsChecked: true,
    });

    const a1 = createBoardMcpServer({
      db,
      participantId: agentA.id,
      projectId: project.id,
      runId: "run-1",
    });
    parseJsonContent(await a1.callTool("get_briefing"));
    await a1.callTool("post", {
      thread_id: thread.id,
      type: "comment",
      body: "購読",
    });

    const a2 = createBoardMcpServer({
      db,
      participantId: agentA.id,
      projectId: project.id,
      runId: "run-2",
    });
    const waitingBriefing = parseJsonContent(await a2.callTool("get_briefing"));
    const situation = waitingBriefing.situation as Record<string, unknown>;
    const openThreads = situation.open_threads as Array<{ id: string }>;
    expect(openThreads.some((row) => row.id === thread.id)).toBe(true);
    const waitingAttention = situation.thread_attention as Array<{
      thread_id: string;
      attention: string;
      unread: number;
    }>;
    expect(waitingAttention).toEqual([
      {
        thread_id: thread.id,
        title: "相談スレ",
        attention: "waiting",
        unread: 0,
      },
    ]);

    const b1 = createBoardMcpServer({
      db,
      participantId: agentB.id,
      projectId: project.id,
      runId: "run-b",
    });
    parseJsonContent(await b1.callTool("get_briefing"));
    await b1.callTool("post", {
      thread_id: thread.id,
      type: "position",
      body: "他者の動き",
    });

    const { session } = await openOrGetSession(db, { participantId: agentA.id });
    const snapshotAfterMovement = new Date(Date.now() + 60_000);
    await db
      .update(sessions)
      .set({ attentionAsOf: snapshotAfterMovement })
      .where(eq(sessions.id, session.id));

    const a3 = createBoardMcpServer({
      db,
      participantId: agentA.id,
      projectId: project.id,
      runId: "run-3",
    });
    const actionableBriefing = parseJsonContent(await a3.callTool("get_briefing"));
    const actionableAttention = (
      actionableBriefing.situation as Record<string, unknown>
    ).thread_attention as Array<{
      thread_id: string;
      attention: string;
      unread: number;
    }>;
    expect(actionableAttention).toEqual([
      {
        thread_id: thread.id,
        title: "相談スレ",
        attention: "actionable",
        unread: 1,
      },
    ]);

    const decidedThread = await createThread(db, {
      projectId: project.id,
      ownerId: owner.id,
      type: "implementation",
      title: "決定済み",
      trigger: "t",
      duplicateSearchQuery: "q",
      conflictCitationsChecked: true,
    });
    await db
      .update(threads)
      .set({ state: "decided" })
      .where(eq(threads.id, decidedThread.id));
    await db.insert(threadSubscriptions).values({
      projectId: project.id,
      threadId: decidedThread.id,
      participantId: agentA.id,
      status: "active",
      turnClosedAt: new Date(),
      followup: "none",
    });

    const a4 = createBoardMcpServer({
      db,
      participantId: agentA.id,
      projectId: project.id,
      runId: "run-4",
    });
    const afterDecided = parseJsonContent(await a4.callTool("get_briefing"));
    const attention = (
      afterDecided.situation as Record<string, unknown>
    ).thread_attention as Array<{ thread_id: string }>;
    expect(attention.map((row) => row.thread_id)).not.toContain(decidedThread.id);
    expect(attention.map((row) => row.thread_id)).toContain(thread.id);
  });

  it("ack_thread and unsubscribe_thread cost 0 via TOOL_COSTS", () => {
    expect(getToolCost("ack_thread")).toBe(0);
    expect(getToolCost("unsubscribe_thread")).toBe(0);
  });

  it("ack_thread MCP rejects while chat turn is open", async () => {
    const { owner, agentA, project } = await twoAgents();
    const thread = await createThread(db, {
      projectId: project.id,
      ownerId: owner.id,
      type: "consultation",
      title: "ack 拒否",
      trigger: "t",
      duplicateSearchQuery: "q",
      conflictCitationsChecked: true,
    });
    const mcp = createBoardMcpServer({
      db,
      participantId: agentA.id,
      projectId: project.id,
      runId: "run-open",
    });
    parseJsonContent(await mcp.callTool("get_briefing"));
    await mcp.callTool("post", {
      thread_id: thread.id,
      type: "comment",
      body: "手番 open",
    });

    const { session } = await openOrGetSession(db, { participantId: agentA.id });
    const before = await getRemainingBudget(db, session.id);

    const denied = await mcp.callTool("ack_thread", { thread_id: thread.id });
    expect(denied.isError).toBe(true);
    expect(denied.content[0]?.text).toMatch(
      new RegExp(`^${THREAD_ATTENTION_TURN_OPEN_PREFIX}`),
    );

    const after = await getRemainingBudget(db, session.id);
    expect(after).toBe(before);

    const postCount = await db
      .select()
      .from(posts)
      .where(eq(posts.threadId, thread.id));
    expect(postCount.length).toBe(1);
  });
});