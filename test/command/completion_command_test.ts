import { afterEach, assertEquals, beforeEach, describe, it } from "../deps.ts";
import { createBufferWriter, Helper, withHistoryDefaults } from "../helpers.ts";
import { completionCommand } from "../../src/command/commands/index.ts";
import { getCompletionSourceCache } from "../../src/completion/source/cache.ts";
import { clearCache, setSettings } from "../../src/settings.ts";

const encodeUtf8Base64 = (value: string): string => {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
};

describe("completionCommand with sourceFunction", () => {
  const helper = new Helper();

  beforeEach(() => {
    helper.saveEnvs();
    clearCache();
    getCompletionSourceCache().clear();
    Deno.env.set("ZENO_DISABLE_BUILTIN_COMPLETION", "1");
  });

  afterEach(() => {
    clearCache();
    getCompletionSourceCache().clear();
    helper.restoreAll();
  });

  it("evaluates sourceFunction and encodes newline separated results", async () => {
    const captured: string[] = [];
    setSettings(withHistoryDefaults({
      snippets: [],
      completions: [{
        name: "dynamic",
        patterns: ["^foo"],
        sourceFunction: (context) => {
          captured.push(context.currentDirectory);
          return ["alpha", "beta"];
        },
      }],
    }));

    const output: string[] = [];
    await completionCommand.execute({
      input: {
        lbuffer: "foo",
        rbuffer: "",
        snippet: undefined,
        dir: undefined,
      },
      writer: createBufferWriter(output),
    });

    assertEquals(output[0], "success");
    assertEquals(output[1], "printf '%s\\n' 'alpha' 'beta'");
    assertEquals(output[5], "none");
    assertEquals(output[6], "u0001");
    assertEquals(captured.length, 1);
    assertEquals(captured[0], Deno.cwd());
  });

  it("uses null separated encoding when --read0 is specified", async () => {
    const invoked: number[] = [];
    setSettings(withHistoryDefaults({
      snippets: [],
      completions: [{
        name: "dynamic",
        patterns: ["^bar"],
        sourceFunction: (_context) => {
          invoked.push(1);
          return ["one", "two"];
        },
        options: { "--read0": true },
      }],
    }));

    const output: string[] = [];
    await completionCommand.execute({
      input: {
        lbuffer: "bar",
        rbuffer: "",
        snippet: undefined,
        dir: undefined,
      },
      writer: createBufferWriter(output),
    });

    assertEquals(output[0], "success");
    assertEquals(output[1], "printf '%s\\0' 'one' 'two'");
    assertEquals(output[5], "none");
    assertEquals(output[6], "u0001");
    assertEquals(invoked.length, 1);
  });

  it("quotes candidates with spaces and single quotes", async () => {
    setSettings(withHistoryDefaults({
      snippets: [],
      completions: [{
        name: "quote",
        patterns: ["^q"],
        sourceFunction: (_context) => ["O'Reilly", "spaced name"],
      }],
    }));

    const output: string[] = [];
    await completionCommand.execute({
      input: {
        lbuffer: "q",
        rbuffer: "",
        snippet: undefined,
        dir: undefined,
      },
      writer: createBufferWriter(output),
    });

    assertEquals(output[0], "success");
    const expected = "printf '%s\\n' 'O'\"'\"'Reilly' 'spaced name'";
    assertEquals(output[1], expected);
    assertEquals(output[5], "none");
    assertEquals(output[6], "u0001");
  });

  it("encodes empty result as printf ''", async () => {
    setSettings(withHistoryDefaults({
      snippets: [],
      completions: [{
        name: "empty",
        patterns: ["^e"],
        sourceFunction: (_context) => [],
      }],
    }));

    const output: string[] = [];
    await completionCommand.execute({
      input: {
        lbuffer: "e",
        rbuffer: "",
        snippet: undefined,
        dir: undefined,
      },
      writer: createBufferWriter(output),
    });

    assertEquals(output[0], "success");
    assertEquals(output[1], "printf ''");
    assertEquals(output[5], "none");
    assertEquals(output[6], "u0001");
  });

  it("supports async sourceFunction", async () => {
    setSettings(withHistoryDefaults({
      snippets: [],
      completions: [{
        name: "async",
        patterns: ["^a"],
        sourceFunction: (_context) => Promise.resolve(["async-value"]),
      }],
    }));

    const output: string[] = [];
    await completionCommand.execute({
      input: {
        lbuffer: "a",
        rbuffer: "",
        snippet: undefined,
        dir: undefined,
      },
      writer: createBufferWriter(output),
    });

    assertEquals(output[0], "success");
    assertEquals(output[1], "printf '%s\\n' 'async-value'");
    assertEquals(output[5], "none");
    assertEquals(output[6], "u0001");
  });

  it("returns failure when sourceFunction throws", async () => {
    setSettings(withHistoryDefaults({
      snippets: [],
      completions: [{
        name: "dynamic",
        patterns: ["^err"],
        sourceFunction: () => {
          throw new Error("boom");
        },
      }],
    }));

    const output: string[] = [];
    await completionCommand.execute({
      input: {
        lbuffer: "err",
        rbuffer: "",
        snippet: undefined,
        dir: undefined,
      },
      writer: createBufferWriter(output),
    });

    assertEquals(output[0], "failure");
    assertEquals(output.length, 1);
  });

  it("emits callbackKind=shell when callback is configured", async () => {
    setSettings(withHistoryDefaults({
      snippets: [],
      completions: [{
        name: "shell-callback",
        patterns: ["^s"],
        sourceFunction: (_context) => ["value"],
        callback: "awk '{print $1}'",
      }],
    }));

    const output: string[] = [];
    await completionCommand.execute({
      input: {
        lbuffer: "s",
        rbuffer: "",
        snippet: undefined,
        dir: undefined,
      },
      writer: createBufferWriter(output),
    });

    assertEquals(output[0], "success");
    assertEquals(output[3], "awk '{print $1}'");
    assertEquals(output[4], "");
    assertEquals(output[5], "shell");
    assertEquals(output[6], "u0001");
  });

  it("emits callbackKind=function when callbackFunction is configured", async () => {
    setSettings(withHistoryDefaults({
      snippets: [],
      completions: [{
        name: "function-callback",
        patterns: ["^f"],
        sourceFunction: (_context) => ["value"],
        callbackFunction: ({ selected }) => selected,
      }],
    }));

    const output: string[] = [];
    await completionCommand.execute({
      input: {
        lbuffer: "f",
        rbuffer: "",
        snippet: undefined,
        dir: undefined,
      },
      writer: createBufferWriter(output),
    });

    assertEquals(output[0], "success");
    assertEquals(output[3], "");
    assertEquals(output[4], "");
    assertEquals(output[5], "function");
    assertEquals(output[6], "u0001");
  });

  it("emits callbackKind=function for sourceCommand + callbackFunction", async () => {
    setSettings(withHistoryDefaults({
      snippets: [],
      completions: [{
        name: "command-function-callback",
        patterns: ["^cmdf"],
        sourceCommand: "printf '%s\\n' value",
        callbackFunction: ({ selected }) => selected,
      }],
    }));

    const output: string[] = [];
    await completionCommand.execute({
      input: {
        lbuffer: "cmdf",
        rbuffer: "",
        snippet: undefined,
        dir: undefined,
      },
      writer: createBufferWriter(output),
    });

    assertEquals(output[0], "success");
    assertEquals(output[1], "printf '%s\\n' value");
    assertEquals(output[5], "function");
    assertEquals(output[6], "u0001");
  });

  it("embeds completion-preview command when previewFunction is configured", async () => {
    Deno.env.delete("ZENO_SOCK");
    Deno.env.delete("ZENO_DISABLE_SOCK");
    setSettings(withHistoryDefaults({
      snippets: [],
      completions: [{
        name: "preview-function",
        patterns: ["^pv"],
        sourceCommand: "printf '%s\\n' value",
        previewFunction: ({ item }) => item,
      }],
    }));

    const output: string[] = [];
    await completionCommand.execute({
      input: {
        lbuffer: "pv ",
        rbuffer: "tail",
        snippet: undefined,
        dir: undefined,
      },
      writer: createBufferWriter(output),
    });

    assertEquals(output[0], "success");
    assertEquals(
      output[2].includes(
        '--preview="(zeno-history-client --zeno-mode=completion-preview',
      ),
      true,
    );
    assertEquals(
      output[2].includes("--input.completionPreview.sourceId='u0001'"),
      true,
    );
    assertEquals(
      output[2].includes("--input.completionPreview.item={}"),
      true,
    );
    assertEquals(
      output[2].includes(
        `--input.completionPreview.lbufferB64='${encodeUtf8Base64("pv ")}'`,
      ),
      true,
    );
    assertEquals(
      output[2].includes(
        `--input.completionPreview.rbufferB64='${encodeUtf8Base64("tail")}'`,
      ),
      true,
    );
    assertEquals(output[2].includes('\\"\\${ZENO_ROOT}/src/cli.ts\\"'), true);
    assertEquals(output[5], "none");
    assertEquals(output[6], "u0001");
  });

  it("passes the socket settings to the completion-preview command", async () => {
    setSettings(withHistoryDefaults({
      snippets: [],
      completions: [{
        name: "preview-function",
        patterns: ["^pv"],
        sourceCommand: "printf '%s\\n' value",
        previewFunction: ({ item }) => item,
      }],
    }));
    const getOptions = async () => {
      const output: string[] = [];
      await completionCommand.execute({
        input: {
          lbuffer: "pv ",
          rbuffer: "",
          snippet: undefined,
          dir: undefined,
        },
        writer: createBufferWriter(output),
      });
      return output[2];
    };

    Deno.env.delete("ZENO_DISABLE_SOCK");
    Deno.env.set("ZENO_SOCK", "/tmp/my dir/zeno.sock");
    assertEquals(
      (await getOptions()).includes(
        "(env -u ZENO_DISABLE_SOCK ZENO_SOCK='/tmp/my dir/zeno.sock' zeno-history-client ",
      ),
      true,
    );

    // fzf replaces placeholders such as `{}`.
    Deno.env.set("ZENO_SOCK", "/tmp/a{}b{q}/zeno.sock");
    assertEquals(
      (await getOptions()).includes(
        "ZENO_SOCK='/tmp/a{''}b{''q}/zeno.sock' zeno-history-client ",
      ),
      true,
    );

    Deno.env.set("ZENO_DISABLE_SOCK", "1");
    assertEquals(
      (await getOptions()).includes(
        "(env ZENO_DISABLE_SOCK=1 zeno-history-client ",
      ),
      true,
    );
  });

  it("keeps preview options single-line for multiline lbuffer/rbuffer", async () => {
    setSettings(withHistoryDefaults({
      snippets: [],
      completions: [{
        name: "preview-function-multiline",
        patterns: [".*"],
        sourceCommand: "printf '%s\\n' value",
        previewFunction: ({ item }) => item,
      }],
    }));

    const output: string[] = [];
    await completionCommand.execute({
      input: {
        lbuffer: 'echo "a`\n$\\',
        rbuffer: "x\ny",
        snippet: undefined,
        dir: undefined,
      },
      writer: createBufferWriter(output),
    });

    assertEquals(output[0], "success");
    assertEquals(output[2].includes("\n"), false);
    assertEquals(
      output[2].includes(
        `--input.completionPreview.lbufferB64='${
          encodeUtf8Base64('echo "a`\n$\\')
        }'`,
      ),
      true,
    );
    assertEquals(
      output[2].includes(
        `--input.completionPreview.rbufferB64='${encodeUtf8Base64("x\ny")}'`,
      ),
      true,
    );
  });

  it("assigns builtin sourceId with b-prefix", async () => {
    Deno.env.delete("ZENO_DISABLE_BUILTIN_COMPLETION");
    setSettings(withHistoryDefaults({
      snippets: [],
      completions: [],
    }));

    const output: string[] = [];
    await completionCommand.execute({
      input: {
        lbuffer: "git add ",
        rbuffer: "",
        snippet: undefined,
        dir: undefined,
      },
      writer: createBufferWriter(output),
    });

    assertEquals(output[0], "success");
    assertEquals(output[5], "shell");
    assertEquals(output[6], "b0001");
  });
});
