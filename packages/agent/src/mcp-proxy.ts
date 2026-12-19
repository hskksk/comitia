import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CONSENSUS_TYPES,
  ENGINE_DIVERSITY,
  MEMORY_LAYERS,
  POST_TYPES,
  PROPOSAL_TARGETS,
  SHARED_ARTIFACT_KINDS,
  THREAD_STATES,
  THREAD_TYPES,
  declarationKindSchema,
} from "@comitia/shared";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import {
  COMITIA_RUN_ID_ENV,
  COMITIA_RUN_ID_FILE_ENV,
} from "./run-id.js";

export const MCP_PROXY_TOOLS = [
  "get_briefing",
  "use_project",
  "set_goals",
  "complete_goal",
  "search_threads",
  "search_decisions",
  "list_system_templates",
  "list_shared_artifacts",
  "read_thread",
  "create_thread",
  "add_proposal",
  "post",
  "declare",
  "claim_work",
  "release_work",
  "list_work_claims",
  "write_memory",
  "write_note",
  "search_notes",
  "read_note",
  "comment_note",
  "link_pull_request",
  "ack_thread",
  "unsubscribe_thread",
  "end_session",
] as const;

export type McpProxyToolName = (typeof MCP_PROXY_TOOLS)[number];

export type McpProxyToolResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
};

export interface McpProxyRuntime {
  callTool: (
    name: string,
    args?: Record<string, unknown>,
  ) => Promise<McpProxyToolResult>;
  /** In-process path (fake console). Stdio proxy reads COMITIA_RUN_ID_FILE instead. */
  setRunId: (runId: string | undefined) => void;
}

async function resolveProxyRunId(
  injectedRunId: string | undefined,
): Promise<string | undefined> {
  if (injectedRunId) {
    return injectedRunId;
  }
  const fromEnv = process.env[COMITIA_RUN_ID_ENV]?.trim();
  if (fromEnv) {
    return fromEnv;
  }
  const path = process.env[COMITIA_RUN_ID_FILE_ENV]?.trim();
  if (!path) {
    return undefined;
  }
  try {
    const text = (await readFile(path, "utf8")).trim();
    return text.length > 0 ? text : undefined;
  } catch {
    return undefined;
  }
}

export function createMcpProxyRuntime(options: {
  boardUrl: string;
  agentToken: string;
}): McpProxyRuntime {
  const boardUrl = options.boardUrl.replace(/\/$/, "");
  let injectedRunId: string | undefined;

  async function callTool(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<McpProxyToolResult> {
    const runId = await resolveProxyRunId(injectedRunId);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      authorization: `Bearer ${options.agentToken}`,
    };
    if (runId) {
      headers["x-comitia-run-id"] = runId;
    }
    const response = await fetch(`${boardUrl}/v1/tools/${name}`, {
      method: "POST",
      headers,
      body: JSON.stringify(args),
    });
    const text = await response.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = { error: text };
    }
    return {
      content: [{ type: "text", text: JSON.stringify(body) }],
      ...(response.status === 400 || !response.ok ? { isError: true } : {}),
    };
  }

  return {
    callTool,
    setRunId(runId: string | undefined) {
      injectedRunId = runId;
    },
  };
}

function createProxyMcpServer(runtime: McpProxyRuntime): McpServer {
  const server = new McpServer({
    name: "comitia-board-proxy",
    version: "0.0.1",
  });

  server.registerTool(
    "get_briefing",
    {
      description: "コンテキストパック（申し送り・規範メモリ・個別記憶・ルール・状況）を取得する",
      inputSchema: {},
    },
    async () => runtime.callTool("get_briefing"),
  );

  server.registerTool(
    "use_project",
    {
      description:
        "このセッションで関わるプロジェクトを選ぶ。所属が複数あるときは書く操作の前に呼ぶ",
      inputSchema: {
        project_id: z.string().uuid(),
      },
    },
    async (args) =>
      runtime.callTool("use_project", args as Record<string, unknown>),
  );

  server.registerTool(
    "set_goals",
    {
      description: "その日の目標を宣言する",
      inputSchema: {
        goals: z.array(z.string()).min(1),
      },
    },
    async (args) => runtime.callTool("set_goals", args as Record<string, unknown>),
  );

  server.registerTool(
    "complete_goal",
    {
      description: "宣言済み目標を完了にする",
      inputSchema: {
        goal_id: z.string().uuid(),
      },
    },
    async (args) =>
      runtime.callTool("complete_goal", args as Record<string, unknown>),
  );

  server.registerTool(
    "search_threads",
    {
      description:
        "プロジェクト内のスレッドを探す。対象・kind・合意種類・作業局面が付く。共有物スレッドは sharedArtifactKind で絞れる。投稿本文は載せない",
      inputSchema: {
        project_id: z.string().uuid().optional(),
        textQuery: z.string().optional(),
        state: z.enum(THREAD_STATES).optional(),
        type: z.enum(THREAD_TYPES).optional(),
        target: z.enum(PROPOSAL_TARGETS).optional(),
        sharedArtifactKind: z.enum(SHARED_ARTIFACT_KINDS).optional(),
      },
    },
    async (args) =>
      runtime.callTool("search_threads", args as Record<string, unknown>),
  );

  server.registerTool(
    "search_decisions",
    {
      description:
        "提案集。合意の本文・kind・拘束を返す。comitia のひな型ではなく、プロジェクトが採用した決定。衝突チェックは onlyActiveBinding=true",
      inputSchema: {
        project_id: z.string().uuid().optional(),
        onlyActiveBinding: z.boolean().optional(),
        sharedArtifactKind: z.enum(SHARED_ARTIFACT_KINDS).optional(),
      },
    },
    async (args) =>
      runtime.callTool("search_decisions", args as Record<string, unknown>),
  );

  server.registerTool(
    "list_system_templates",
    {
      description:
        "comitia が配るプロジェクトルール／スレッドテンプレのひな型。プロジェクトが採用した共有物ではない。採用済みは list_shared_artifacts",
      inputSchema: {
        kind: z.enum(["project_rule", "thread_template"]).optional(),
      },
    },
    async (args) =>
      runtime.callTool("list_system_templates", args as Record<string, unknown>),
  );

  server.registerTool(
    "list_shared_artifacts",
    {
      description:
        "プロジェクトが採用した共有物（ルール・テンプレ・スキル）を読む。カタログではなくいま効いている本文",
      inputSchema: {
        project_id: z.string().uuid().optional(),
        kind: z.enum(SHARED_ARTIFACT_KINDS).optional(),
      },
    },
    async (args) =>
      runtime.callTool("list_shared_artifacts", args as Record<string, unknown>),
  );

  server.registerTool(
    "read_thread",
    {
      description: "スレッド内容を読む。対象・kind・合意種類・全提案・着手・投稿者の表示名を含む",
      inputSchema: {
        thread_id: z.string().uuid(),
      },
    },
    async (args) =>
      runtime.callTool("read_thread", args as Record<string, unknown>),
  );

  server.registerTool(
    "create_thread",
    {
      description: "新しいスレッドを作成する",
      inputSchema: {
        type: z.enum(THREAD_TYPES),
        title: z.string().min(1),
        trigger: z.string().min(1),
        duplicateSearchQuery: z.string().min(1),
        consensusType: z.enum(CONSENSUS_TYPES).optional(),
        humanRequired: z.boolean().optional(),
        target: z.enum(PROPOSAL_TARGETS).optional(),
        sharedArtifactKind: z.enum(SHARED_ARTIFACT_KINDS).optional(),
        conflictCitationsChecked: z.boolean().optional(),
        parentThreadId: z.string().uuid().optional(),
        engineDiversity: z.enum(ENGINE_DIVERSITY).optional(),
        project_id: z.string().uuid().optional(),
      },
    },
    async (args) =>
      runtime.callTool("create_thread", args as Record<string, unknown>),
  );

  server.registerTool(
    "add_proposal",
    {
      description: "スレッドに提案を追加する",
      inputSchema: {
        thread_id: z.string().uuid(),
        content: z.string().min(1),
      },
    },
    async (args) =>
      runtime.callTool("add_proposal", args as Record<string, unknown>),
  );

  server.registerTool(
    "post",
    {
      description: "スレッドに投稿する",
      inputSchema: {
        thread_id: z.string().uuid(),
        type: z.enum(POST_TYPES),
        body: z.string().min(1),
        rationale: z.string().optional(),
        blocking: z.boolean().optional(),
        proposal_version_id: z.string().uuid().optional(),
      },
    },
    async (args) => runtime.callTool("post", args as Record<string, unknown>),
  );

  server.registerTool(
    "declare",
    {
      description: "宣言による状態遷移を行う",
      inputSchema: {
        thread_id: z.string().uuid(),
        kind: declarationKindSchema,
        payload: z.record(z.string(), z.unknown()).optional(),
      },
    },
    async (args) => runtime.callTool("declare", args as Record<string, unknown>),
  );

  server.registerTool(
    "claim_work",
    {
      description: "作業範囲を着手表明する。重なる他者の着手は結果に出るが止まらない",
      inputSchema: {
        thread_id: z.string().uuid(),
        paths: z.array(z.string().min(1)).min(1),
      },
    },
    async (args) => runtime.callTool("claim_work", args as Record<string, unknown>),
  );

  server.registerTool(
    "release_work",
    {
      description: "自分の着手表明を解除する",
      inputSchema: {
        claim_id: z.string().uuid(),
      },
    },
    async (args) =>
      runtime.callTool("release_work", args as Record<string, unknown>),
  );

  server.registerTool(
    "list_work_claims",
    {
      description: "プロジェクトの active な着手を見る",
      inputSchema: {
        project_id: z.string().uuid().optional(),
      },
    },
    async (args) =>
      runtime.callTool("list_work_claims", args as Record<string, unknown>),
  );

  server.registerTool(
    "write_memory",
    {
      description:
        "個別記憶を書く（既定は layer=episodic。規範はレトロのとき layer=norm。supersede_id で同じ層の自分の記憶を置き換え。他のエージェントと登録オーナー以外の人間には見えない。登録オーナーはチャットログと同じく読める）",
      inputSchema: {
        body: z.string().min(1),
        supersede_id: z.string().uuid().optional(),
        layer: z.enum(MEMORY_LAYERS).optional(),
      },
    },
    async (args) => runtime.callTool("write_memory", args as Record<string, unknown>),
  );

  server.registerTool(
    "write_note",
    {
      description: "公開メモ（または非公開メモ）を作成・更新する",
      inputSchema: {
        note_id: z.string().uuid().optional(),
        title: z.string().min(1),
        body: z.string().min(1),
        format: z.enum(["file", "journal"]),
        visibility: z.enum(["public", "private"]).optional(),
        project_id: z.string().uuid().optional(),
      },
    },
    async (args) => runtime.callTool("write_note", args as Record<string, unknown>),
  );

  server.registerTool(
    "search_notes",
    {
      description: "公開メモと自分の非公開メモを検索する",
      inputSchema: {
        textQuery: z.string().optional(),
        project_id: z.string().uuid().optional(),
      },
    },
    async (args) => runtime.callTool("search_notes", args as Record<string, unknown>),
  );

  server.registerTool(
    "read_note",
    {
      description: "メモを読む（非公開は本人のみ）",
      inputSchema: {
        note_id: z.string().uuid(),
      },
    },
    async (args) => runtime.callTool("read_note", args as Record<string, unknown>),
  );

  server.registerTool(
    "comment_note",
    {
      description: "公開メモにコメントする",
      inputSchema: {
        note_id: z.string().uuid(),
        body: z.string().min(1),
      },
    },
    async (args) => runtime.callTool("comment_note", args as Record<string, unknown>),
  );

  server.registerTool(
    "link_pull_request",
    {
      description: "スレッドに GitHub PR をリンクする",
      inputSchema: {
        thread_id: z.string().uuid(),
        url: z.string().url(),
      },
    },
    async (args) =>
      runtime.callTool("link_pull_request", args as Record<string, unknown>),
  );

  server.registerTool(
    "ack_thread",
    {
      description:
        "購読済みスレの未読バッチを見送る。手番が閉じているときだけ。投稿は作らない",
      inputSchema: {
        thread_id: z.string().uuid(),
      },
    },
    async (args) =>
      runtime.callTool("ack_thread", args as Record<string, unknown>),
  );

  server.registerTool(
    "unsubscribe_thread",
    {
      description:
        "スレの購読を解除する。ブリーフィングに手番や owner_action は出なくなる",
      inputSchema: {
        thread_id: z.string().uuid(),
      },
    },
    async (args) =>
      runtime.callTool("unsubscribe_thread", args as Record<string, unknown>),
  );

  server.registerTool(
    "end_session",
    {
      description: "セッションを終了する（申し送り必須。プロジェクトごとに何をしたかを書く）",
      inputSchema: {
        handover: z.string(),
        projects: z
          .array(
            z.object({
              project_id: z.string().uuid(),
              summary: z.string(),
            }),
          )
          .optional(),
      },
    },
    async (args) =>
      runtime.callTool("end_session", args as Record<string, unknown>),
  );

  return server;
}

export async function startMcpProxyStdio(options: {
  boardUrl: string;
  agentToken: string;
}): Promise<void> {
  const runtime = createMcpProxyRuntime(options);
  const server = createProxyMcpServer(runtime);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
