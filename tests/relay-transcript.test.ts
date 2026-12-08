/**
 * In-memory transcript cache of a Relay Bridge (ADR-0040 §6): what a handoff
 * can read back from the frames that passed through — nothing else.
 */

import { describe, expect, it } from "vitest";

import { RelayTranscript } from "../src/relay/transcript.js";

const META = { backendKind: "antigravity", workspacePath: "/work/repo" };

function chunk(text: string): Record<string, unknown> {
  return { sessionUpdate: "agent_message_chunk", content: { type: "text", text } };
}

function rows(transcript: RelayTranscript, sessionId = "s1"): string[] {
  return transcript.export(sessionId, META)!.entries.map((e) => `${e.role}:${e.text}`);
}

describe("RelayTranscript", () => {
  it("answers null for a session it never saw", () => {
    expect(new RelayTranscript().export("nope", META)).toBeNull();
  });

  it("records prompts and folds streamed reply chunks into one entry", () => {
    const transcript = new RelayTranscript();
    transcript.noteUserPrompt("s1", [{ type: "text", text: "Add a README" }]);
    transcript.observe("s1", chunk("Sure, "));
    transcript.observe("s1", chunk("adding "));
    transcript.observe("s1", chunk("it now."));

    expect(transcript.export("s1", META)).toEqual({
      backendKind: "antigravity",
      sessionId: "s1",
      workspacePath: "/work/repo",
      entries: [
        { role: "user", text: "Add a README", timestamp: expect.any(Number) },
        { role: "assistant", text: "Sure, adding it now.", timestamp: expect.any(Number) },
      ],
      touchedFiles: [],
    });
  });

  it("drops a user row that merely repeats the prompt just recorded", () => {
    const transcript = new RelayTranscript();
    transcript.noteUserPrompt("s1", [{ type: "text", text: "hello" }]);
    transcript.observe("s1", {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "hello" },
    });
    expect(rows(transcript)).toEqual(["user:hello"]);
  });

  it("a history replay replaces the live cache instead of storing every turn twice", () => {
    const transcript = new RelayTranscript();
    transcript.noteUserPrompt("s1", [{ type: "text", text: "hello" }]);
    transcript.observe("s1", chunk("hi there"));

    // The same conversation, replayed by a later resume.
    transcript.replayStarted("s1");
    transcript.observe("s1", {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "hello" },
    });
    transcript.observe("s1", chunk("hi there"));
    transcript.observe("s1", chunk(" And more."));
    transcript.replayEnded("s1");

    expect(rows(transcript)).toEqual(["user:hello", "assistant:hi there And more."]);
  });

  it("a prompt submitted while the replay window is open survives the replacement", () => {
    const transcript = new RelayTranscript();
    transcript.noteUserPrompt("s1", [{ type: "text", text: "first" }]);
    transcript.replayStarted("s1");
    transcript.noteUserPrompt("s1", [{ type: "text", text: "meanwhile" }]);
    transcript.observe("s1", chunk("replayed reply"));
    transcript.replayEnded("s1");
    expect(rows(transcript)).toEqual(["user:meanwhile", "assistant:replayed reply"]);
  });

  it("a replay that delivers nothing leaves the cache alone", () => {
    const transcript = new RelayTranscript();
    transcript.noteUserPrompt("s1", [{ type: "text", text: "hello" }]);
    transcript.replayStarted("s1");
    transcript.replayEnded("s1");
    transcript.noteUserPrompt("s1", [{ type: "text", text: "next" }]);
    transcript.observe("s1", chunk("reply"));
    expect(rows(transcript)).toEqual(["user:hello", "user:next", "assistant:reply"]);
  });

  it("a replay that leaves out the reply a turn is still streaming keeps that reply whole", () => {
    const transcript = new RelayTranscript();
    transcript.noteUserPrompt("s1", [{ type: "text", text: "second" }]);
    transcript.observe("s1", chunk("Sure, "));
    transcript.observe("s1", chunk("adding "));

    // The engine's store, read while the turn runs: every finished row, and
    // none of the reply still being generated.
    transcript.replayStarted("s1", true);
    transcript.observe("s1", {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "first" },
    });
    transcript.observe("s1", chunk("an earlier answer"));
    transcript.observe("s1", {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "second" },
    });
    transcript.replayEnded("s1");
    transcript.observe("s1", chunk("it now."));

    expect(rows(transcript)).toEqual([
      "user:first",
      "assistant:an earlier answer",
      "user:second",
      "assistant:Sure, adding it now.",
    ]);
  });

  it("with no reply being streamed, nothing is kept and the turn's next reply is its own entry", () => {
    const transcript = new RelayTranscript();
    transcript.noteUserPrompt("s1", [{ type: "text", text: "second" }]);
    transcript.replayStarted("s1", true);
    transcript.observe("s1", {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "first" },
    });
    transcript.observe("s1", chunk("an earlier answer"));
    transcript.observe("s1", {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "second" },
    });
    transcript.replayEnded("s1");
    transcript.observe("s1", chunk("a new reply"));

    expect(rows(transcript)).toEqual([
      "user:first",
      "assistant:an earlier answer",
      "user:second",
      "assistant:a new reply",
    ]);
  });

  it("a replay that keeps the streaming reply but delivers nothing leaves the cache alone", () => {
    const transcript = new RelayTranscript();
    transcript.noteUserPrompt("s1", [{ type: "text", text: "second" }]);
    transcript.observe("s1", chunk("Sure, "));
    transcript.replayStarted("s1", true);
    transcript.replayEnded("s1");
    transcript.observe("s1", chunk("adding"));
    expect(rows(transcript)).toEqual(["user:second", "assistant:Sure, adding"]);
  });

  it("starts a new reply entry after a tool call, and collects the files", () => {
    const transcript = new RelayTranscript();
    transcript.observe("s1", chunk("Let me look."));
    transcript.observe("s1", {
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      title: "Read README.md",
      content: [
        { type: "content", content: { type: "text", text: "x" }, path: "/work/repo/README.md" },
      ],
      locations: [{ path: "/work/repo/src/index.ts", line: 1 }],
    });
    transcript.observe("s1", {
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      status: "completed",
      content: [
        { type: "diff", path: "/work/repo/README.md" },
        { type: "diff", path: "/work/repo/NEW.md" },
      ],
    });
    transcript.observe("s1", chunk("Done."));

    const exported = transcript.export("s1", META)!;
    expect(exported.entries.map((e) => e.text)).toEqual(["Let me look.", "Done."]);
    expect(exported.touchedFiles).toEqual([
      "/work/repo/README.md",
      "/work/repo/src/index.ts",
      "/work/repo/NEW.md",
    ]);
  });

  it("unrelated update kinds do not split a streamed reply", () => {
    const transcript = new RelayTranscript();
    transcript.observe("s1", chunk("Think"));
    transcript.observe("s1", { sessionUpdate: "agent_thought_chunk", content: { text: "…" } });
    transcript.observe("s1", { sessionUpdate: "usage_update", usage: { totalTokens: 9 } });
    transcript.observe("s1", { sessionUpdate: "state_update", state: "running" });
    transcript.observe("s1", chunk("ing"));
    expect(rows(transcript)).toEqual(["assistant:Thinking"]);
  });

  it("carries the title and the newest completed compaction summary", () => {
    const transcript = new RelayTranscript();
    transcript.observe("s1", { sessionUpdate: "session_info_update", title: "Fix the build" });
    transcript.observe("s1", {
      sessionUpdate: "compaction_update",
      status: "in_progress",
      summary: "partial",
    });
    transcript.observe("s1", {
      sessionUpdate: "compaction_update",
      status: "completed",
      summary: { type: "text", text: "Earlier: the build failed on typings." },
    });
    expect(transcript.export("s1", META)).toMatchObject({
      title: "Fix the build",
      compactionSummary: "Earlier: the build failed on typings.",
    });
  });

  it("keeps sessions apart and forgets on request", () => {
    const transcript = new RelayTranscript();
    transcript.noteUserPrompt("a", [{ type: "text", text: "A" }]);
    transcript.noteUserPrompt("b", [{ type: "text", text: "B" }]);
    expect(transcript.export("a", META)!.entries).toHaveLength(1);
    transcript.forget("a");
    expect(transcript.export("a", META)).toBeNull();
    expect(transcript.export("b", META)!.entries).toHaveLength(1);
  });

  it("keeps only the newest entries once past the cap", () => {
    const transcript = new RelayTranscript();
    for (let i = 0; i < 205; i++) {
      transcript.observe("s1", {
        sessionUpdate: "agent_message",
        content: { type: "text", text: `m${i}` },
      });
    }
    const entries = transcript.export("s1", META)!.entries;
    expect(entries).toHaveLength(200);
    expect(entries[0]?.text).toBe("m5");
    expect(entries[199]?.text).toBe("m204");
  });

  it("caps an entry and a folded reply at the newest 16k characters", () => {
    const transcript = new RelayTranscript();
    const long = "x".repeat(20_000);
    transcript.observe("s1", chunk(long));
    transcript.observe("s1", chunk(`${long} tail`));
    const entries = transcript.export("s1", META)!.entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]?.text).toHaveLength(16_000);
    expect(entries[0]?.text.endsWith(" tail")).toBe(true);
  });

  it("records nothing for updates without text", () => {
    const transcript = new RelayTranscript();
    transcript.noteUserPrompt("s1", [{ type: "text", text: "   " }]);
    transcript.observe("s1", { sessionUpdate: "agent_message_chunk", content: {} });
    transcript.observe("s1", { sessionUpdate: "plan_update", entries: [] });
    expect(transcript.export("s1", META)).toMatchObject({ entries: [], touchedFiles: [] });
  });

  it("reads text from either the content block or a message field", () => {
    const transcript = new RelayTranscript();
    transcript.observe("s1", {
      sessionUpdate: "agent_message",
      content: [
        { type: "text", text: "a" },
        { type: "text", text: "b" },
      ],
    });
    transcript.observe("s1", { sessionUpdate: "agent_message", message: "c" });
    expect(rows(transcript)).toEqual(["assistant:a\n\nb", "assistant:c"]);
  });
});
