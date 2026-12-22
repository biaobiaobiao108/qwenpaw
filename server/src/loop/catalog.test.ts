// Gate catalog parity with Python loop/catalog.py: describe()
// output is compared (parsed) against the exact dict produced by
// pydantic model_json_schema() in the Python implementation.
import { describe, expect, test } from "bun:test";
import { getGateCatalog } from "./catalog.ts";
import { compileLoopMode } from "./compiler.ts";

const PYTHON_DESCRIBE = JSON.parse(
  '[\n {\n  "type": "iteration",\n  "title": "Iteration limit",\n  "description": "Stop after a fixed number of loop iterations.",\n  "category": "limits",\n  "schema": {\n   "additionalProperties": false,\n   "description": "Iteration gate parameters.",\n   "properties": {\n    "max_iterations": {\n     "default": 40,\n     "maximum": 500,\n     "minimum": 1,\n     "title": "Max Iterations",\n     "type": "integer"\n    }\n   },\n   "title": "IterationParams",\n   "type": "object"\n  },\n  "cost": "none",\n  "exclusive_group": null\n },\n {\n  "type": "doom_loop",\n  "title": "Repetition protection",\n  "description": "Detect repeated tool calls and change strategy.",\n  "category": "safety",\n  "schema": {\n   "$defs": {\n    "DoomLoopStageConfig": {\n     "description": "One escalation stage in doom loop detection.",\n     "properties": {\n      "after": {\n       "description": "Trigger after N consecutive repetitions",\n       "minimum": 1,\n       "title": "After",\n       "type": "integer"\n      },\n      "action": {\n       "default": "modify_prompt",\n       "description": "Action when triggered: \'modify_prompt\' or \'stop\'",\n       "title": "Action",\n       "type": "string"\n      },\n      "prompt": {\n       "default": "",\n       "description": "Warning text (modify_prompt) or stop reason (stop)",\n       "title": "Prompt",\n       "type": "string"\n      }\n     },\n     "required": [\n      "after"\n     ],\n     "title": "DoomLoopStageConfig",\n     "type": "object"\n    }\n   },\n   "additionalProperties": false,\n   "description": "Repetition protection parameters.",\n   "properties": {\n    "window_size": {\n     "default": 3,\n     "maximum": 20,\n     "minimum": 2,\n     "title": "Window Size",\n     "type": "integer"\n    },\n    "similarity_threshold": {\n     "default": 1.0,\n     "maximum": 1.0,\n     "minimum": 0.0,\n     "title": "Similarity Threshold",\n     "type": "number"\n    },\n    "stages": {\n     "items": {\n      "$ref": "#/$defs/DoomLoopStageConfig"\n     },\n     "title": "Stages",\n     "type": "array"\n    }\n   },\n   "title": "DoomLoopParams",\n   "type": "object"\n  },\n  "cost": "none",\n  "exclusive_group": null\n },\n {\n  "type": "token_budget",\n  "title": "Token budget",\n  "description": "Limit prompt and completion token usage.",\n  "category": "limits",\n  "schema": {\n   "additionalProperties": false,\n   "description": "Token budget parameters.",\n   "properties": {\n    "max_total_tokens": {\n     "anyOf": [\n      {\n       "minimum": 1,\n       "type": "integer"\n      },\n      {\n       "type": "null"\n      }\n     ],\n     "default": 120000,\n     "title": "Max Total Tokens"\n    },\n    "max_prompt_tokens": {\n     "anyOf": [\n      {\n       "minimum": 1,\n       "type": "integer"\n      },\n      {\n       "type": "null"\n      }\n     ],\n     "default": null,\n     "title": "Max Prompt Tokens"\n    },\n    "max_completion_tokens": {\n     "anyOf": [\n      {\n       "minimum": 1,\n       "type": "integer"\n      },\n      {\n       "type": "null"\n      }\n     ],\n     "default": null,\n     "title": "Max Completion Tokens"\n    }\n   },\n   "title": "TokenBudgetParams",\n   "type": "object"\n  },\n  "cost": "none",\n  "exclusive_group": null\n },\n {\n  "type": "timeout",\n  "title": "Loop time limit",\n  "description": "Stop at the next loop boundary after elapsed time.",\n  "category": "limits",\n  "schema": {\n   "additionalProperties": false,\n   "description": "Elapsed time limit checked only at loop boundaries.",\n   "properties": {\n    "max_seconds": {\n     "default": 1800.0,\n     "maximum": 86400.0,\n     "minimum": 1.0,\n     "title": "Max Seconds",\n     "type": "number"\n    }\n   },\n   "title": "TimeoutParams",\n   "type": "object"\n  },\n  "cost": "none",\n  "exclusive_group": null\n },\n {\n  "type": "tool_call_budget",\n  "title": "Tool-call budget",\n  "description": "Limit all calls and selected tools.",\n  "category": "limits",\n  "schema": {\n   "additionalProperties": false,\n   "description": "Global and per-tool call limits.",\n   "properties": {\n    "max_calls": {\n     "anyOf": [\n      {\n       "maximum": 10000,\n       "minimum": 1,\n       "type": "integer"\n      },\n      {\n       "type": "null"\n      }\n     ],\n     "default": 30,\n     "title": "Max Calls"\n    },\n    "per_tool": {\n     "additionalProperties": {\n      "type": "integer"\n     },\n     "title": "Per Tool",\n     "type": "object"\n    }\n   },\n   "title": "ToolCallBudgetParams",\n   "type": "object"\n  },\n  "cost": "none",\n  "exclusive_group": null\n },\n {\n  "type": "qualitative_rubric",\n  "title": "Qualitative completion check",\n  "description": "Check text responses without tool calls using natural-language criteria.",\n  "category": "quality",\n  "schema": {\n   "additionalProperties": false,\n   "description": "Natural-language rubric parameters.",\n   "properties": {\n    "use_decision_model": {\n     "default": false,\n     "title": "Use Decision Model",\n     "type": "boolean"\n    },\n    "rubric": {\n     "default": "Verify the task before stopping. Continue if work remains.",\n     "maxLength": 8192,\n     "minLength": 1,\n     "title": "Rubric",\n     "type": "string"\n    },\n    "max_evaluations": {\n     "default": 1,\n     "maximum": 10,\n     "minimum": 1,\n     "title": "Max Evaluations",\n     "type": "integer"\n    }\n   },\n   "title": "QualitativeRubricParams",\n   "type": "object"\n  },\n  "cost": "model_call",\n  "exclusive_group": "completion_rubric"\n },\n {\n  "type": "completion_rubric",\n  "title": "Completion signal check",\n  "description": "Check text responses without tool calls for a completion signal.",\n  "category": "quality",\n  "schema": {\n   "additionalProperties": false,\n   "description": "Agent-native binary completion rubric parameters.",\n   "properties": {\n    "prompt": {\n     "default": "Treat the task as complete only when every explicit user requirement has been addressed. If any requirement remains, the task is incomplete and work must continue until it is addressed.",\n     "maxLength": 8192,\n     "minLength": 1,\n     "title": "Prompt",\n     "type": "string"\n    },\n    "completion_signal": {\n     "default": "COMPLETED",\n     "maxLength": 64,\n     "minLength": 1,\n     "pattern": "^[^\\\\r\\\\n]+$",\n     "title": "Completion Signal",\n     "type": "string"\n    },\n    "max_evaluations": {\n     "default": 3,\n     "maximum": 10,\n     "minimum": 1,\n     "title": "Max Evaluations",\n     "type": "integer"\n    }\n   },\n   "title": "CompletionRubricParams",\n   "type": "object"\n  },\n  "cost": "model_call",\n  "exclusive_group": "completion_rubric"\n }\n]',
) as unknown[];

describe("gate catalog describe", () => {
  test("matches Python describe() output", () => {
    expect(getGateCatalog().describe() as unknown).toEqual(PYTHON_DESCRIBE);
  });
});

describe("gate catalog validation", () => {
  const catalog = getGateCatalog();
  const bad: Array<[string, Record<string, unknown>, string]> = [
    ["iteration", { max_iterations: 600 }, "less than or equal to 500"],
    ["iteration", { x: 1 }, "Extra inputs are not permitted"],
    [
      "token_budget",
      { max_total_tokens: null },
      "At least one token limit is required",
    ],
    [
      "tool_call_budget",
      { max_calls: null, per_tool: {} },
      "At least one tool call limit is required",
    ],
    [
      "tool_call_budget",
      { per_tool: { "": 3 } },
      "Per-tool limits require names and positive values",
    ],
    [
      "completion_rubric",
      { prompt: "   ", completion_signal: "OK" },
      "Completion rubric text cannot be blank",
    ],
    ["qualitative_rubric", { rubric: "" }, "at least 1 character"],
    ["doom_loop", { window_size: 1 }, "greater than or equal to 2"],
    ["nope", {}, "Unknown built-in gate type: nope"],
  ];
  for (const [type, params, message] of bad) {
    test(`${type} rejects ${JSON.stringify(params)}`, () => {
      expect(() => catalog.validateParams(type, params)).toThrow(message);
    });
  }

  test("defaults are applied", () => {
    expect(catalog.validateParams("iteration", {})).toEqual({
      max_iterations: 40,
    });
    expect(catalog.validateParams("token_budget", {})).toEqual({
      max_total_tokens: 120000,
      max_prompt_tokens: null,
      max_completion_tokens: null,
    });
    expect(
      catalog.validateParams("completion_rubric", {
        prompt: " x ",
        completion_signal: " DONE ",
      }),
    ).toEqual({
      prompt: "x",
      completion_signal: "DONE",
      max_evaluations: 3,
    });
  });

  test("completion signal with newline rejected", () => {
    expect(() =>
      catalog.validateParams("completion_rubric", {
        prompt: "x",
        completion_signal: "A\nB",
      }),
    ).toThrow("should match pattern");
  });

  test("exclusive group rejects both rubric gates", () => {
    expect(() =>
      catalog.validateExclusiveGroups([
        "qualitative_rubric",
        "completion_rubric",
      ]),
    ).toThrow("both claim exclusive group 'completion_rubric'");
  });
});

describe("compileLoopMode", () => {
  test("orders enabled gates by index*10 and skips disabled", () => {
    const handler = compileLoopMode({
      gates: [
        { id: "i1", type: "iteration", enabled: true, params: {} },
        { id: "t1", type: "timeout", enabled: false, params: {} },
        { id: "d1", type: "doom_loop", enabled: true, params: {} },
      ],
    });
    expect(handler.gates.map((g) => g.name)).toEqual(["i1", "d1"]);
    // Python enumerates the enabled list only: index*10 = 0, 10.
    expect(handler.gates.map((g) => g.priority)).toEqual([0, 10]);
  });

  test("invalid params fail compilation", () => {
    expect(() =>
      compileLoopMode({
        gates: [
          {
            id: "i1",
            type: "iteration",
            enabled: false,
            params: { max_iterations: 0 },
          },
        ],
      }),
    ).toThrow("greater than or equal to 1");
  });
});
