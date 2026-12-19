import "../test/helpers.js";
import { describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { db } from "../test/helpers.js";
import {
  events,
  posts,
  sessions,
  threadSubscriptions,
  threads,
} from "../db/schema.js";
import { createBoardMcpServer } from "../mcp/create-server.js";
import { seedOwnerAgentProject } from "../test/human-fixtures.js";
import { registerParticipant } from "./participants.js";
import { createProject } from "./projects.js";
import { adoptDefaultFounding } from "./founding.js";
import { addMembership } from "./memberships.js";
import { createThread } from "./threads.js";
import { addPost } from "./posts.js";
import { declare } from "./declare.js";
import { recordEvent } from "./events.js";
import {
  ackThreadSubscription,
  countBatchMovements,
  isMovementForViewer,
  THREAD_ATTENTION_CLOSED_PREFIX,
  THREAD_ATTENTION_TURN_OPEN_PREFIX,
  THREAD_ATTENTION_WAITING_PREFIX,
  unsubscribeThreadSubscription,
} from "./thread-attention.js";
import {
  endSession,
  openOrGetSession,
  prepareSessionStart,
} from "./sessions.js";
import { getRemainingBudget } from "./activity.js";
import { archiveThread } from "./archive.js";

describe("M31-2 thread attention domain", () => {
  function utcAt(dayOffset: number, hour = 8, minute = 0): Date {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() + dayOffset);
    d.setUTCHours(hour, minute, 0, 0);
    return d;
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

  function parseJsonContent(result: { content: Array<{ text: string }> }) {
    const text = result.content[0]?.text ?? "{}";
    return JSON.parse(text) as Record<string, unknown>;
  }

  function mcp(
    participantId: string,
    projectId: string,
    runId?: string | (() => string),
  ) {
    const server = createBoardMcpServer({ db, participantId, projectId, runId });
    return { ...server, parseJsonContent };
  }

  async function humanThread(projectId: string, ownerId: string) {
    return createThread(db, {
      projectId,
      ownerId,
      type: "consultation",
      title: "相談",
      trigger: "きっかけ",
      duplicateSearchQuery: "q",
      conflictCitationsChecked: true,
    });
  }

  it("1. 購読の無いエージェントの最初の post は残る", async () => {
    const { agentA, project } = await twoAgents();
    const thread = await humanThread(project.id, project.ownerParticipantId);
    const { callTool, parseJsonContent } = mcp(agentA.id, project.id, "run-1");
    parseJsonContent(await callTool("get_briefing"));
    const result = await callTool("post", {
      thread_id: thread.id,
      type: "comment",
      body: "初回",
    });
    expect(result.isError).toBeUndefined();
    const count = await db.select().from(posts).where(eq(posts.threadId, thread.id));
    expect(count.length).toBe(1);
  });

  it("2. 同じ run id の post のあとの add_proposal は残る", async () => {
    const { agentA, project } = await twoAgents();
    const thread = await humanThread(project.id, project.ownerParticipantId);
    const { callTool, parseJsonContent } = mcp(agentA.id, project.id, "run-1");
    parseJsonContent(await callTool("get_briefing"));
    await callTool("post", {
      thread_id: thread.id,
      type: "position",
      body: "立場",
    });
    const proposal = await callTool("add_proposal", {
      thread_id: thread.id,
      content: "案",
    });
    expect(proposal.isError).toBeUndefined();
  });

  it("3. ヘッダ無しの二回は暗黙 id が同じで二つとも残る", async () => {
    const { agentA, project } = await twoAgents();
    const thread = await humanThread(project.id, project.ownerParticipantId);
    const { callTool, parseJsonContent } = mcp(agentA.id, project.id);
    parseJsonContent(await callTool("get_briefing"));
    expect(
      (await callTool("post", {
        thread_id: thread.id,
        type: "comment",
        body: "一",
      })).isError,
    ).toBeUndefined();
    expect(
      (await callTool("post", {
        thread_id: thread.id,
        type: "comment",
        body: "二",
      })).isError,
    ).toBeUndefined();
    const rows = await db.select().from(posts).where(eq(posts.threadId, thread.id));
    expect(rows.length).toBe(2);
  });

  it("4. 別 run・空バッチでは雑談 post が waiting で増えない", async () => {
    const { agentA, project } = await twoAgents();
    const thread = await humanThread(project.id, project.ownerParticipantId);
    const a1 = mcp(agentA.id, project.id, "run-a");
    parseJsonContent(await a1.callTool("get_briefing"));
    await a1.callTool("post", {
      thread_id: thread.id,
      type: "comment",
      body: "一回目",
    });

    const a2 = mcp(agentA.id, project.id, "run-b");
    await a2.callTool("get_briefing");
    const denied = await a2.callTool("post", {
      thread_id: thread.id,
      type: "comment",
      body: "二回目",
    });
    expect(denied.isError).toBe(true);
    expect(denied.content[0]?.text).toMatch(
      new RegExp(`^${THREAD_ATTENTION_WAITING_PREFIX}`),
    );
    const rows = await db.select().from(posts).where(eq(posts.threadId, thread.id));
    expect(rows.length).toBe(1);
  });

  it("5. attentionAsOf より前の他者 position があれば次の雑談 post は残る", async () => {
    const { agentA, agentB, project } = await twoAgents();
    const thread = await humanThread(project.id, project.ownerParticipantId);
    const t0 = utcAt(0, 8);
    const { session } = await openOrGetSession(db, { participantId: agentA.id });
    await db
      .update(sessions)
      .set({ startedAt: t0, attentionAsOf: t0 })
      .where(eq(sessions.id, session.id));

    const a1 = mcp(agentA.id, project.id, "run-1");
    await a1.callTool("get_briefing");
    await a1.callTool("post", {
      thread_id: thread.id,
      type: "comment",
      body: "購読",
    });

    const a2 = mcp(agentA.id, project.id, "run-2");
    await a2.callTool("get_briefing");

    const movementAt = utcAt(0, 10);
    const bPost = await addPost(db, {
      threadId: thread.id,
      authorId: agentB.id,
      type: "position",
      body: "他者",
    });
    await db
      .update(events)
      .set({ createdAt: movementAt })
      .where(sql`${events.payload}->>'postId' = ${bPost.id}`);

    await db
      .update(sessions)
      .set({ attentionAsOf: utcAt(0, 12) })
      .where(eq(sessions.id, session.id));

    const a3 = mcp(agentA.id, project.id, "run-3");
    const ok = await a3.callTool("post", {
      thread_id: thread.id,
      type: "comment",
      body: "返信",
    });
    expect(ok.isError).toBeFalsy();
    void bPost;
  });

  it("6. 同じ UTC 日のセッション開始後の他者投稿は手番を開かない", async () => {
    const { agentA, agentB, project } = await twoAgents();
    const thread = await humanThread(project.id, project.ownerParticipantId);
    const started = utcAt(0, 8);
    const { session } = await openOrGetSession(db, { participantId: agentA.id });
    await db
      .update(sessions)
      .set({
        startedAt: started,
        attentionAsOf: started,
      })
      .where(eq(sessions.id, session.id));

    const a1 = mcp(agentA.id, project.id, "run-1");
    await a1.callTool("get_briefing");
    await a1.callTool("post", {
      thread_id: thread.id,
      type: "comment",
      body: "初",
    });

    await addPost(db, {
      threadId: thread.id,
      authorId: agentB.id,
      type: "position",
      body: "同日後",
    });
    await db
      .update(events)
      .set({ createdAt: utcAt(0, 9) })
      .where(eq(events.threadId, thread.id));

    const a2 = mcp(agentA.id, project.id, "run-2");
    await a2.callTool("get_briefing");
    const denied = await a2.callTool("post", {
      thread_id: thread.id,
      type: "comment",
      body: "拒否",
    });
    expect(denied.isError).toBe(true);
    expect(denied.content[0]?.text).toMatch(
      new RegExp(`^${THREAD_ATTENTION_WAITING_PREFIX}`),
    );
  });

  it("7. UTC 日が変わると attentionAsOf が進みバッチに入る", async () => {
    const { agentA, agentB, project } = await twoAgents();
    const thread = await humanThread(project.id, project.ownerParticipantId);
    const day1 = utcAt(0, 8);
    const { session } = await openOrGetSession(db, { participantId: agentA.id });
    await db
      .update(sessions)
      .set({ startedAt: day1, attentionAsOf: day1 })
      .where(eq(sessions.id, session.id));

    const a1 = mcp(agentA.id, project.id, "run-1");
    await a1.callTool("get_briefing");
    await a1.callTool("post", {
      thread_id: thread.id,
      type: "comment",
      body: "初",
    });

    const bPost = await addPost(db, {
      threadId: thread.id,
      authorId: agentB.id,
      type: "position",
      body: "当日分",
    });
    await db
      .update(events)
      .set({ createdAt: utcAt(0, 10) })
      .where(sql`${events.payload}->>'postId' = ${bPost.id}`);

    const a2 = mcp(agentA.id, project.id, "run-2");
    await a2.callTool("get_briefing");

    const day2 = utcAt(1, 8);
    const { advanceThreadAttention } = await import("./thread-attention.js");
    await advanceThreadAttention(db, {
      sessionId: session.id,
      participantId: agentA.id,
      now: day2,
      runId: "run-2",
      created: false,
    });

    const a3 = mcp(agentA.id, project.id, "run-3");
    await a3.callTool("get_briefing");
    const ok = await a3.callTool("post", {
      thread_id: thread.id,
      type: "comment",
      body: "翌日",
    });
    expect(ok.isError).toBeUndefined();
  });

  it("8. 動きの判定カタログ", async () => {
    const { agentA, agentB, project } = await twoAgents();
    const thread = await humanThread(project.id, project.ownerParticipantId);
    const viewer = agentA.id;
    const base = {
      actorParticipantId: agentB.id,
      threadId: thread.id,
      createdAt: new Date(),
    };

    expect(
      isMovementForViewer(
        {
          ...base,
          kind: "post_added",
          payload: { type: "approval" },
        },
        viewer,
      ),
    ).toBe(false);
    expect(
      isMovementForViewer(
        {
          ...base,
          kind: "post_added",
          payload: { type: "objection" },
        },
        viewer,
      ),
    ).toBe(true);
    expect(
      isMovementForViewer(
        {
          ...base,
          kind: "post_added",
          payload: { type: "report", cause: "work_claimed" },
        },
        viewer,
      ),
    ).toBe(false);
    expect(
      isMovementForViewer(
        { ...base, kind: "work_claimed", payload: {} },
        viewer,
      ),
    ).toBe(true);
    const sysParticipant = await registerParticipant(db, {
      kind: "system",
      displayName: "sys",
    });
    expect(
      isMovementForViewer(
        {
          kind: "state_changed",
          actorParticipantId: sysParticipant.id,
          threadId: thread.id,
          payload: {},
          createdAt: new Date(),
        },
        viewer,
      ),
    ).toBe(true);
  });

  it("9. declare と claim_work は待ちでも成功し手番は開かない", async () => {
    const { agentA, owner, project } = await twoAgents();
    const consult = await humanThread(project.id, owner.id);
    const a1 = mcp(agentA.id, project.id, "run-1");
    parseJsonContent(await a1.callTool("get_briefing"));
    await a1.callTool("post", {
      thread_id: consult.id,
      type: "comment",
      body: "購読",
    });

    const a2 = mcp(agentA.id, project.id, "run-2");
    await a2.callTool("get_briefing");
    await declare(db as import("../db/test-setup.js").DbClient, {
      threadId: consult.id,
      actorId: owner.id,
      kind: "reject_thread",
      payload: { summary: "見送り" },
    });

    const impl = await createThread(db, {
      projectId: project.id,
      ownerId: agentA.id,
      type: "implementation",
      title: "実装",
      trigger: "t",
      duplicateSearchQuery: "q",
      conflictCitationsChecked: true,
    });
    await db
      .update(threads)
      .set({ state: "decided" })
      .where(eq(threads.id, impl.id));

    const b1 = mcp(agentA.id, project.id, "run-3");
    await b1.callTool("get_briefing");
    await b1.callTool("post", {
      thread_id: impl.id,
      type: "comment",
      body: "着手前",
    });
    const b2 = mcp(agentA.id, project.id, "run-4");
    await b2.callTool("get_briefing");
    const claimResult = await b2.callTool("claim_work", {
      thread_id: impl.id,
      paths: ["src/"],
    });
    expect(claimResult.isError).toBeUndefined();

    const [sub] = await db
      .select()
      .from(threadSubscriptions)
      .where(eq(threadSubscriptions.threadId, impl.id));
    expect(sub?.turnOpenRunId).toBeNull();
  });

  it("10. 人間の二度目 post は成功し購読行はできない", async () => {
    const { owner, project } = await seedOwnerAgentProject(db);
    const thread = await humanThread(project.id, owner.id);
    await addPost(db, {
      threadId: thread.id,
      authorId: owner.id,
      type: "comment",
      body: "一",
    });
    await addPost(db, {
      threadId: thread.id,
      authorId: owner.id,
      type: "comment",
      body: "二",
    });
    const subs = await db
      .select()
      .from(threadSubscriptions)
      .where(eq(threadSubscriptions.threadId, thread.id));
    expect(subs.length).toBe(0);
  });

  it("11. 立てたオーナーの翌日一塊", async () => {
    const { agentA, project } = await twoAgents();
    const day1 = utcAt(0, 8);
    const { session } = await openOrGetSession(db, { participantId: agentA.id });
    await db
      .update(sessions)
      .set({ startedAt: day1, attentionAsOf: day1 })
      .where(eq(sessions.id, session.id));

    const a1 = mcp(agentA.id, project.id, "run-1");
    await a1.callTool("get_briefing");
    const created = parseJsonContent(
      await a1.callTool("create_thread", {
        type: "consultation",
        title: "オーナースレ",
        trigger: "t",
        duplicateSearchQuery: "q",
        conflictCitationsChecked: true,
      }),
    );
    const threadId = created.thread_id as string;

    const [subAfterCreate] = await db
      .select()
      .from(threadSubscriptions)
      .where(eq(threadSubscriptions.threadId, threadId));
    expect(subAfterCreate?.turnOpenRunId).toBe("run-1");

    const a2 = mcp(agentA.id, project.id, "run-2");
    await a2.callTool("get_briefing");
    const [subAfterBrief] = await db
      .select()
      .from(threadSubscriptions)
      .where(eq(threadSubscriptions.threadId, threadId));
    expect(subAfterBrief?.turnOpenRunId).toBeNull();
    const sameDay = await a2.callTool("post", {
      thread_id: threadId,
      type: "comment",
      body: "同日二回目",
    });
    expect(sameDay.isError).toBe(true);

    const day2 = utcAt(1, 8);
    const { advanceThreadAttention } = await import("./thread-attention.js");
    await advanceThreadAttention(db, {
      sessionId: session.id,
      participantId: agentA.id,
      now: day2,
      runId: "run-3",
      created: false,
    });

    const a3 = mcp(agentA.id, project.id, "run-3");
    await a3.callTool("get_briefing");
    const follow = await a3.callTool("post", {
      thread_id: threadId,
      type: "comment",
      body: "翌日一塊",
    });
    expect(follow.isError).toBeUndefined();

    const a4 = mcp(agentA.id, project.id, "run-4");
    await a4.callTool("get_briefing");
    const after = await a4.callTool("post", {
      thread_id: threadId,
      type: "comment",
      body: "三回目",
    });
    expect(after.isError).toBe(true);
  });

  it("12. ack 後は同じバッチで再拒否", async () => {
    const { agentA, agentB, project } = await twoAgents();
    const thread = await humanThread(project.id, project.ownerParticipantId);
    const attention = utcAt(-1, 12);
    const { session } = await openOrGetSession(db, { participantId: agentA.id });
    await db
      .update(sessions)
      .set({ attentionAsOf: attention, startedAt: attention })
      .where(eq(sessions.id, session.id));

    const a1 = mcp(agentA.id, project.id, "run-1");
    await a1.callTool("get_briefing");
    await a1.callTool("post", {
      thread_id: thread.id,
      type: "comment",
      body: "購読",
    });

    const a2pre = mcp(agentA.id, project.id, "run-2");
    await a2pre.callTool("get_briefing");

    await addPost(db, {
      threadId: thread.id,
      authorId: agentB.id,
      type: "position",
      body: "動き",
    });
    await db
      .update(events)
      .set({ createdAt: utcAt(-1, 11) })
      .where(
        and(eq(events.threadId, thread.id), eq(events.kind, "post_added")),
      );

    const attentionLater = utcAt(0, 13);
    const { advanceThreadAttention } = await import("./thread-attention.js");
    await advanceThreadAttention(db, {
      sessionId: session.id,
      participantId: agentA.id,
      now: attentionLater,
      runId: "run-2",
      created: false,
    });

    await ackThreadSubscription(db, {
      participantId: agentA.id,
      threadId: thread.id,
      sessionId: session.id,
    });

    const a2 = mcp(agentA.id, project.id, "run-2");
    await a2.callTool("get_briefing");
    const denied = await a2.callTool("post", {
      thread_id: thread.id,
      type: "comment",
      body: "書けない",
    });
    expect(denied.isError).toBe(true);
  });

  it("13. 購読解除後の最初だけ成功し followup は戻らない", async () => {
    const { agentA, project } = await twoAgents();
    const thread = await humanThread(project.id, project.ownerParticipantId);
    const a1 = mcp(agentA.id, project.id, "run-1");
    await a1.callTool("get_briefing");
    await a1.callTool("post", {
      thread_id: thread.id,
      type: "comment",
      body: "購読",
    });
    await unsubscribeThreadSubscription(db, {
      participantId: agentA.id,
      threadId: thread.id,
    });

    const a2 = mcp(agentA.id, project.id, "run-2");
    await a2.callTool("get_briefing");
    expect(
      (
        await a2.callTool("post", {
          thread_id: thread.id,
          type: "comment",
          body: "再購読",
        })
      ).isError,
    ).toBeUndefined();

    const a3 = mcp(agentA.id, project.id, "run-3");
    await a3.callTool("get_briefing");
    expect(
      (
        await a3.callTool("post", {
          thread_id: thread.id,
          type: "comment",
          body: "拒否",
        })
      ).isError,
    ).toBe(true);

    const [sub] = await db
      .select()
      .from(threadSubscriptions)
      .where(eq(threadSubscriptions.participantId, agentA.id));
    expect(sub?.followup).toBe("used");
  });

  it("14. 自分の Event ではバッチが開かない", async () => {
    const { agentA, project } = await twoAgents();
    const thread = await humanThread(project.id, project.ownerParticipantId);
    const attention = utcAt(-1, 12);
    const { session } = await openOrGetSession(db, { participantId: agentA.id });
    await db
      .update(sessions)
      .set({ attentionAsOf: attention, startedAt: attention })
      .where(eq(sessions.id, session.id));

    const a1 = mcp(agentA.id, project.id, "run-1");
    await a1.callTool("get_briefing");
    await a1.callTool("post", {
      thread_id: thread.id,
      type: "comment",
      body: "購読",
    });

    await recordEvent(db, {
      projectId: project.id,
      threadId: thread.id,
      actorParticipantId: agentA.id,
      kind: "post_added",
      payload: { type: "comment" },
    });
    await db
      .update(events)
      .set({ createdAt: utcAt(-1, 11) })
      .where(eq(events.threadId, thread.id));

    const unread = await countBatchMovements(db, {
      participantId: agentA.id,
      threadId: thread.id,
      attentionAsOf: attention,
      turnClosedAt: attention,
      ackedThrough: null,
      turnOpenRunId: null,
    });
    expect(unread).toBe(0);
  });

  it("15. 拒否の残量は減らない", async () => {
    const { agentA, project } = await twoAgents();
    const thread = await humanThread(project.id, project.ownerParticipantId);
    const { session } = await openOrGetSession(db, { participantId: agentA.id });
    const before = await getRemainingBudget(db, session.id);

    const a1 = mcp(agentA.id, project.id, "run-1");
    await a1.callTool("get_briefing");
    await a1.callTool("post", {
      thread_id: thread.id,
      type: "comment",
      body: "一",
    });

    const a2 = mcp(agentA.id, project.id, "run-2");
    await a2.callTool("get_briefing");
    await a2.callTool("post", {
      thread_id: thread.id,
      type: "comment",
      body: "拒否",
    });

    expect(await getRemainingBudget(db, session.id)).toBe(before - 5);
  });

  it("16. 開いたセッションへの session.start は attentionAsOf を動かさない", async () => {
    const { agentA, project } = await twoAgents();
    const { session, inserted } = await openOrGetSession(db, {
      participantId: agentA.id,
    });
    expect(inserted).toBe(true);
    const asOf = utcAt(0, 8);
    await db
      .update(sessions)
      .set({ attentionAsOf: asOf, startedAt: asOf })
      .where(eq(sessions.id, session.id));

    await prepareSessionStart(db, { participantId: agentA.id });
    const [row] = await db
      .select()
      .from(sessions)
      .where(eq(sessions.id, session.id));
    expect(row?.attentionAsOf?.toISOString()).toBe(asOf.toISOString());
  });

  it("17. end_session 後の session.start は新行で startedAt より前の動きがバッチに入る", async () => {
    const { agentA, agentB, project } = await twoAgents();
    const thread = await humanThread(project.id, project.ownerParticipantId);
    const { session } = await openOrGetSession(db, { participantId: agentA.id });
    await endSession(db, {
      sessionId: session.id,
      handover: "終了",
    });

    const t0 = utcAt(0, 8);
    const a1 = mcp(agentA.id, project.id, "run-1");
    await a1.callTool("get_briefing");
    const { session: session2 } = await openOrGetSession(db, {
      participantId: agentA.id,
    });
    await db
      .update(sessions)
      .set({ startedAt: t0, attentionAsOf: t0 })
      .where(eq(sessions.id, session2.id));

    const movementAt = utcAt(0, 9);
    const bPost = await addPost(db, {
      threadId: thread.id,
      authorId: agentB.id,
      type: "position",
      body: "あいだ",
    });
    await db
      .update(events)
      .set({ createdAt: movementAt })
      .where(sql`${events.payload}->>'postId' = ${bPost.id}`);

    await a1.callTool("post", {
      thread_id: thread.id,
      type: "comment",
      body: "初",
    });

    await db
      .update(sessions)
      .set({ attentionAsOf: utcAt(0, 12) })
      .where(eq(sessions.id, session2.id));

    const a2 = mcp(agentA.id, project.id, "run-2");
    await a2.callTool("get_briefing");
    const ok = await a2.callTool("post", {
      thread_id: thread.id,
      type: "comment",
      body: "動きへ",
    });
    expect(ok.isError).toBeFalsy();
  });

  it("18. 手番 open の ack は拒み行を変えない", async () => {
    const { agentA, project } = await twoAgents();
    const thread = await humanThread(project.id, project.ownerParticipantId);
    const a1 = mcp(agentA.id, project.id, "run-1");
    await a1.callTool("get_briefing");
    await a1.callTool("post", {
      thread_id: thread.id,
      type: "comment",
      body: "open",
    });
    const { session } = await openOrGetSession(db, { participantId: agentA.id });
    await expect(
      ackThreadSubscription(db, {
        participantId: agentA.id,
        threadId: thread.id,
        sessionId: session.id,
      }),
    ).rejects.toThrow(THREAD_ATTENTION_TURN_OPEN_PREFIX);

    const [sub] = await db
      .select()
      .from(threadSubscriptions)
      .where(eq(threadSubscriptions.threadId, thread.id));
    expect(sub?.turnOpenRunId).toBe("run-1");
  });

  it("19. 手番 open の unsubscribe は成功し followup=used", async () => {
    const { agentA, project } = await twoAgents();
    const day1 = utcAt(-1);
    const { session } = await openOrGetSession(db, { participantId: agentA.id });
    await db
      .update(sessions)
      .set({ startedAt: day1, attentionAsOf: day1 })
      .where(eq(sessions.id, session.id));

    const a1 = mcp(agentA.id, project.id, "run-1");
    await a1.callTool("get_briefing");
    const created = parseJsonContent(
      await a1.callTool("create_thread", {
        type: "consultation",
        title: "t",
        trigger: "t",
        duplicateSearchQuery: "q",
        conflictCitationsChecked: true,
      }),
    );
    await unsubscribeThreadSubscription(db, {
      participantId: agentA.id,
      threadId: created.thread_id as string,
    });
    const [sub] = await db
      .select()
      .from(threadSubscriptions)
      .where(eq(threadSubscriptions.participantId, agentA.id));
    expect(sub?.followup).toBe("used");
    expect(sub?.turnOpenRunId).toBeNull();
    void session;
  });

  it("20. complete/reject/archive で closed、雑談は拒む", async () => {
    const { agentA, owner, project } = await twoAgents();
    const thread = await createThread(db, {
      projectId: project.id,
      ownerId: agentA.id,
      type: "brainstorm",
      title: "b",
      trigger: "t",
      duplicateSearchQuery: "q",
      conflictCitationsChecked: true,
    });

    const a1 = mcp(agentA.id, project.id, "run-1");
    await a1.callTool("get_briefing");
    await a1.callTool("post", {
      thread_id: thread.id,
      type: "comment",
      body: "購読",
    });

    await declare(db as import("../db/test-setup.js").DbClient, {
      threadId: thread.id,
      actorId: agentA.id,
      kind: "complete_thread",
      payload: {},
    });

    const a2 = mcp(agentA.id, project.id, "run-2");
    await a2.callTool("get_briefing");
    const denied = await a2.callTool("post", {
      thread_id: thread.id,
      type: "comment",
      body: "不可",
    });
    expect(denied.content[0]?.text).toMatch(
      new RegExp(`^${THREAD_ATTENTION_CLOSED_PREFIX}`),
    );

    const thread2 = await humanThread(project.id, owner.id);
    const a3 = mcp(agentA.id, project.id, "run-1");
    await a3.callTool("get_briefing");
    await a3.callTool("post", {
      thread_id: thread2.id,
      type: "comment",
      body: "x",
    });
    await declare(db as import("../db/test-setup.js").DbClient, {
      threadId: thread2.id,
      actorId: owner.id,
      kind: "reject_thread",
      payload: { summary: "却下" },
    });

    const thread3 = await humanThread(project.id, owner.id);
    const a4 = mcp(agentA.id, project.id, "run-1");
    await a4.callTool("get_briefing");
    await a4.callTool("post", {
      thread_id: thread3.id,
      type: "comment",
      body: "y",
    });
    await archiveThread(db, {
      threadId: thread3.id,
      actorId: owner.id,
    });

    const closed = await db
      .select()
      .from(threadSubscriptions)
      .where(eq(threadSubscriptions.status, "closed"));
    expect(closed.length).toBeGreaterThanOrEqual(3);
  });
});