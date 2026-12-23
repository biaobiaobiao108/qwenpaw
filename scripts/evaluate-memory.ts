// Manual evaluation harness, not part of CI: needs a real model,
// embedding and reranker service via MEMORY_EVAL_* env vars.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { textMsg, msgText } from "../server/src/agentscope/message.ts";
import { collectChat } from "../server/src/providers/client.ts";
import { BUILTIN_PROVIDERS } from "../server/src/providers/provider-catalog.ts";
import { ReMeLightMemoryManager } from "../server/src/agents/memory/memory-manager.ts";

function required(name: string) {
  const value = process.env["MEMORY_EVAL_" + name];
  if (!value) throw Error("Missing MEMORY_EVAL_" + name);
  return value;
}
const baseUrl = required("URL").replace(/\/(responses)?$/, "");
const model = required("MODEL");
const key = required("KEY");
function service(prefix: string) {
  if (!process.env["MEMORY_EVAL_" + prefix + "_URL"]) return undefined;
  return {
    base_url: required(prefix + "_URL"),
    api_key: required(prefix + "_KEY"),
    model_name: required(prefix + "_MODEL"),
    enabled: true,
    dimensions: Number(process.env.MEMORY_EVAL_DIMENSIONS ?? 1024),
    use_dimensions: true,
  };
}
const embedding = service("EMBEDDING"),
  ranker = service("RERANK");
const preset = BUILTIN_PROVIDERS.find(
  (p) => p.protocol === "openai_responses",
)!;
const ws = await mkdtemp(join(tmpdir(), "qp-evaluation-"));
const manager = new ReMeLightMemoryManager({
  agentId: "evaluation",
  workspaceDir: ws,
  tokenEstimateDivisor: 4,
  profile: {
    running: {
      reme_light_memory_config: {
        auto_memory_generate_tags: true,
        auto_memory_search_config: { enabled: true, max_results: 1 },
        embedding_model_config: embedding,
        reranker_config: ranker,
      },
    },
  },
  summarize: async ([system, ...messages]) => {
    const response = await collectChat(
      { ...preset, baseUrl },
      key,
      { model, system: msgText(system!), messages },
      fetch,
      AbortSignal.timeout(60000),
    );
    return response.text;
  },
});
try {
  await manager.start();
  const inputs = [
    "请记住我的首选饮品是乌龙茶。",
    "我平时骑自行车上班。",
    "北辰项目的发布负责人是沈青。",
    "我的猫叫松饼。",
    "更正一下，我的首选饮品现在改为燕麦拿铁，以后别再推荐以前的饮料。",
    "早上好，谢谢！",
  ];
  for (const [i, input] of inputs.entries())
    await manager.autoMemory([textMsg("user", input)], {
      session_id: "session-" + i,
    });
  const facts = await manager.listFacts();
  const cases: [string[], RegExp][] = [
    [["我爱喝什么？"], /燕麦拿铁/],
    [["我通常怎样通勤？"], /自行车/],
    [["北辰项目最近进度如何？", "那谁负责发布？"], /沈青/],
    [["我的宠物猫叫什么名字？"], /松饼/],
    [["谈谈我的饮品偏好。", "那我现在最喜欢哪款？"], /燕麦拿铁/],
    [["北辰的上线归谁管？"], /沈青/],
  ];
  let hit = 0,
    returned = 0;
  const missed: number[] = [];
  for (const [i, [questions, wanted]] of cases.entries()) {
    const recall = await manager.autoMemorySearch({
      session: "eval",
      messages: questions.map((q) => textMsg("user", q)),
    });
    if (recall) returned++;
    if (recall && wanted.test(recall.text)) hit++;
    else missed.push(i + 1);
  }
  const obsolete = facts.filter((f) => f.fact.includes("乌龙茶")).length;
  const found = [/燕麦拿铁/, /自行车/, /沈青/, /松饼/].filter((re) =>
    facts.some((f) => re.test(f.fact)),
  ).length;
  const traces = (await manager.listFacts()).flatMap((f) => f.recalls);
  const reranked = traces.filter((t) => t.reason.includes("rerank")).length;
  console.log(
    JSON.stringify(
      {
        model,
        facts: facts.length,
        extracted: found,
        expected: 4,
        obsolete,
        conflicts: facts.filter((f) => f.pending).length,
        hit,
        returned,
        queries: cases.length,
        hitRate: hit / cases.length,
        missed,
        reranked,
      },
      null,
      2,
    ),
  );
  if (
    found !== 4 ||
    obsolete ||
    hit !== cases.length ||
    (ranker && reranked === 0)
  )
    process.exitCode = 1;
} finally {
  await manager.close();
  await rm(ws, { recursive: true, force: true });
}
