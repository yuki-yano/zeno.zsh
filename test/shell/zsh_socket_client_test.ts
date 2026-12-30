import { assert, assertEquals, describe, it, path } from "../deps.ts";
import {
  hasZsh,
  parseNullSeparatedPairs,
  REPO_ROOT,
  shellQuote,
  ZSH_FUNCTIONS_DIR,
} from "./zsh_test_utils.ts";

const runZshScript = async (
  script: string,
  options: {
    allowFailure?: boolean;
  } = {},
): Promise<{
  code: number;
  success: boolean;
  stdout: Uint8Array;
  stderr: string;
  durationMs: number;
}> => {
  const startedAt = Date.now();
  const result = await new Deno.Command("zsh", {
    args: ["-lc", script],
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  const durationMs = Date.now() - startedAt;
  const stderr = new TextDecoder().decode(result.stderr).trimEnd();

  if (!result.success && options.allowFailure !== true) {
    throw new Error(`zsh script failed: ${stderr}`);
  }

  return {
    code: result.code,
    success: result.success,
    stdout: result.stdout,
    stderr,
    durationMs,
  };
};

const createZshPrintHelpers = (): string[] => [
  "function zeno-test-print-kv() {",
  '  local key="$1"',
  '  local value="$2"',
  '  print -rn -- "$key"',
  "  print -rn -- $'\\0'",
  '  print -rn -- "$value"',
  "  print -rn -- $'\\0'",
  "}",
];

// Create an executable for ZENO_SERVER_BIN in $DIR.
const createServerBin = (...lines: string[]): string[] => [
  `print -rl -- '#!/bin/sh' ${lines.map(shellQuote).join(" ")} >"$DIR/server"`,
  'chmod +x "$DIR/server"',
  'export ZENO_SERVER_BIN="$DIR/server"',
];

// Deno.uid() requires --allow-sys.
const isRoot = async (): Promise<boolean> => {
  const { stdout } = await new Deno.Command("id", { args: ["-u"] }).output();
  return new TextDecoder().decode(stdout).trim() === "0";
};

describe("zsh socket client behavior", () => {
  it("zeno-client reads a full response from the socket server", async () => {
    if (!await hasZsh()) {
      return;
    }

    const tempDir = await Deno.makeTempDir({
      prefix: "zeno-zsh-client-success-",
    });
    const socketPath = path.join(tempDir, "zeno.sock");
    const listener = Deno.listen({ transport: "unix", path: socketPath });
    const encoder = new TextEncoder();

    const serverTask = (async () => {
      const conn = await listener.accept();
      try {
        await conn.read(new Uint8Array(4096));
        await conn.write(encoder.encode("success\npayload\n"));
        await conn.closeWrite();
      } finally {
        conn.close();
        listener.close();
      }
    })();

    try {
      const script = [
        "emulate -L zsh",
        "unsetopt err_return err_exit",
        "function add-zsh-hook() { :; }",
        ...createZshPrintHelpers(),
        `fpath=(${shellQuote(ZSH_FUNCTIONS_DIR)} $fpath)`,
        "autoload -Uz zeno-enable-sock",
        `export ZENO_SOCK=${shellQuote(socketPath)}`,
        `export ZENO_SOCK_DIR=${shellQuote(tempDir)}`,
        "zeno-enable-sock",
        "output_file=$(mktemp)",
        'if zeno-client --zeno-mode=pid >"$output_file"; then',
        "  exit_code=0",
        "else",
        '  exit_code="$?"',
        "fi",
        'output="$(<"$output_file")"',
        'rm -f -- "$output_file"',
        'zeno-test-print-kv "STATUS" "$exit_code"',
        'zeno-test-print-kv "OUTPUT" "$output"',
        "",
      ].join("\n");

      const result = await runZshScript(script);
      const parsed = parseNullSeparatedPairs(result.stdout, [
        "STATUS",
        "OUTPUT",
      ]);

      assertEquals(parsed.STATUS, "0");
      assertEquals(parsed.OUTPUT, "success\npayload");
    } finally {
      await serverTask;
      await Deno.remove(tempDir, { recursive: true }).catch(() => undefined);
    }
  });

  it("zeno-client times out instead of blocking indefinitely", async () => {
    if (!await hasZsh()) {
      return;
    }

    const tempDir = await Deno.makeTempDir({
      prefix: "zeno-zsh-client-timeout-",
    });
    const socketPath = path.join(tempDir, "zeno.sock");
    const listener = Deno.listen({ transport: "unix", path: socketPath });

    const serverTask = (async () => {
      const conn = await listener.accept();
      try {
        await conn.read(new Uint8Array(4096));
        await new Promise((resolve) => setTimeout(resolve, 1500));
      } finally {
        conn.close();
        listener.close();
      }
    })();

    try {
      const script = [
        "emulate -L zsh",
        "unsetopt err_return err_exit",
        "function add-zsh-hook() { :; }",
        `fpath=(${shellQuote(ZSH_FUNCTIONS_DIR)} $fpath)`,
        "autoload -Uz zeno-enable-sock",
        `export ZENO_SOCK=${shellQuote(socketPath)}`,
        `export ZENO_SOCK_DIR=${shellQuote(tempDir)}`,
        "export ZENO_CLIENT_TIMEOUT_SECONDS=0.1",
        "zeno-enable-sock",
        "zeno-client --zeno-mode=pid",
        "",
      ].join("\n");

      const result = await runZshScript(script, { allowFailure: true });

      assertEquals(result.code, 124);
      assertEquals(new TextDecoder().decode(result.stdout), "");
      assert(
        result.durationMs < 500,
        `expected timeout under 500ms, got ${result.durationMs}ms`,
      );
    } finally {
      await serverTask;
      await Deno.remove(tempDir, { recursive: true }).catch(() => undefined);
    }
  });

  it("zeno-call-client-and-fallback falls back to direct execution after client failure", async () => {
    if (!await hasZsh()) {
      return;
    }

    const tempDir = await Deno.makeTempDir({
      prefix: "zeno-zsh-client-fallback-",
    });
    const socketPath = path.join(tempDir, "zeno.sock");
    const listener = Deno.listen({ transport: "unix", path: socketPath });

    try {
      const script = [
        "emulate -L zsh",
        "unsetopt err_return err_exit",
        "typeset -g CLIENT_CALLS=0 START_CALLS=0 RESET_CALLS=0",
        "function zeno-client() { CLIENT_CALLS=$(( CLIENT_CALLS + 1 )); return 124 }",
        "function zeno-start-server() { START_CALLS=$(( START_CALLS + 1 )); return 1 }",
        "function zeno-reset-socket-state() {",
        "  RESET_CALLS=$(( RESET_CALLS + 1 ))",
        "  ZENO_PID=''",
        '  rm -f -- "$ZENO_SOCK"',
        "}",
        'function zeno() { print -rn -- "fallback:$*" }',
        "function zeno-enable-sock() { :; }",
        ...createZshPrintHelpers(),
        `fpath=(${shellQuote(ZSH_FUNCTIONS_DIR)} $fpath)`,
        "autoload -Uz zeno-call-client-and-fallback",
        `export ZENO_SOCK=${shellQuote(socketPath)}`,
        `export ZENO_SOCK_DIR=${shellQuote(tempDir)}`,
        "export ZENO_PID=99999",
        "output_file=$(mktemp)",
        'if zeno-call-client-and-fallback --zeno-mode=pid >"$output_file"; then',
        "  exit_code=0",
        "else",
        '  exit_code="$?"',
        "fi",
        'output="$(<"$output_file")"',
        'rm -f -- "$output_file"',
        'zeno-test-print-kv "STATUS" "$exit_code"',
        'zeno-test-print-kv "OUTPUT" "$output"',
        'zeno-test-print-kv "CLIENT_CALLS" "$CLIENT_CALLS"',
        'zeno-test-print-kv "START_CALLS" "$START_CALLS"',
        'zeno-test-print-kv "RESET_CALLS" "$RESET_CALLS"',
        "",
      ].join("\n");

      const result = await runZshScript(script);
      const parsed = parseNullSeparatedPairs(result.stdout, [
        "STATUS",
        "OUTPUT",
        "CLIENT_CALLS",
        "START_CALLS",
        "RESET_CALLS",
      ]);

      assertEquals(parsed.STATUS, "0");
      assertEquals(parsed.OUTPUT, "fallback:--zeno-mode=pid");
      assertEquals(parsed.CLIENT_CALLS, "1");
      assertEquals(parsed.START_CALLS, "1");
      // Not reset after the failed start, as the server may still be starting.
      assertEquals(parsed.RESET_CALLS, "1");
    } finally {
      listener.close();
      await Deno.remove(tempDir, { recursive: true }).catch(() => undefined);
    }
  });

  // Pause the server to simulate a slow response.
  const pausedServerCases = [
    {
      name: "ZENO_PID is empty",
      steps: ["request", "pause-and-request"],
    },
    {
      name: "ZENO_PID is set",
      steps: ["request", "zeno-set-pid", "pause-and-request"],
    },
    {
      name: "the server was already replaced in a subshell",
      steps: [
        "request",
        "zeno-set-pid",
        "pause-and-request",
        "pause-and-request",
      ],
    },
  ];

  for (const { name, steps } of pausedServerCases) {
    it(`leaves no server behind after a client timeout when ${name}`, async () => {
      if (!await hasZsh()) {
        return;
      }

      const tempDir = await Deno.makeTempDir({ prefix: "zeno-zsh-orphan-" });

      try {
        const script = [
          "emulate -L zsh",
          "function add-zsh-hook() { :; }",
          ...createZshPrintHelpers(),
          `fpath=(${shellQuote(ZSH_FUNCTIONS_DIR)} $fpath)`,
          "autoload -Uz zeno-enable-sock zeno-call-client-and-fallback",
          'function zeno() { print -r -- "fallback" }',
          `export ZENO_ROOT=${shellQuote(REPO_ROOT)}`,
          `export ZENO_SOCK=${shellQuote(path.join(tempDir, "zeno.sock"))}`,
          `export ZENO_SOCK_DIR=${shellQuote(tempDir)}`,
          "export ZENO_CLIENT_TIMEOUT_SECONDS=1",
          "unset ZENO_DISABLE_SOCK ZENO_SERVER_BIN",
          "zeno-enable-sock",
          "typeset -a PIDS",
          "typeset OUTPUT",
          // Widgets call the client in a command substitution.
          "function request() {",
          "  OUTPUT=$(zeno-call-client-and-fallback --zeno-mode=pid)",
          '  PIDS+=("$OUTPUT")',
          "}",
          "function pause-and-request() {",
          "  local paused_pid=$PIDS[-1]",
          '  kill -STOP "$paused_pid"',
          "  request",
          '  kill -CONT "$paused_pid" 2>/dev/null',
          "}",
          ...steps,
          "zeno-stop-server",
          // Init may take a moment to reap the killed processes.
          "typeset -a alive",
          "for i in {1..40}; do",
          "  alive=()",
          "  for pid in $PIDS; do",
          '    kill -0 "$pid" 2>/dev/null && alive+=("$pid")',
          "  done",
          "  (( $#alive )) || break",
          "  sleep 0.05",
          "done",
          "(( $#alive )) && kill -KILL $alive",
          "typeset -aU started=(${PIDS:#fallback})",
          'zeno-test-print-kv "STARTED" "$#started"',
          'zeno-test-print-kv "ALIVE" "$#alive"',
          'zeno-test-print-kv "FILES" "$(ls -A "$ZENO_SOCK_DIR")"',
          "",
        ].join("\n");

        const result = await runZshScript(script);
        const parsed = parseNullSeparatedPairs(result.stdout, [
          "STARTED",
          "ALIVE",
          "FILES",
        ]);

        const expectedServers = steps.filter((step) =>
          step.endsWith("request")
        ).length;
        assertEquals(parsed.ALIVE, "0");
        assertEquals(parsed.STARTED, String(expectedServers));
        assertEquals(parsed.FILES, "");
      } finally {
        await Deno.remove(tempDir, { recursive: true }).catch(() => undefined);
      }
    });
  }

  it("kills only a process whose start time matches", async () => {
    if (!await hasZsh()) {
      return;
    }

    const tempDir = await Deno.makeTempDir({ prefix: "zeno-zsh-pid-reuse-" });

    try {
      const script = [
        "emulate -L zsh",
        "function add-zsh-hook() { :; }",
        ...createZshPrintHelpers(),
        `fpath=(${shellQuote(ZSH_FUNCTIONS_DIR)} $fpath)`,
        "autoload -Uz zeno-enable-sock",
        `export ZENO_SOCK=${shellQuote(path.join(tempDir, "zeno.sock"))}`,
        `export ZENO_SOCK_DIR=${shellQuote(tempDir)}`,
        "zeno-enable-sock",
        "function check() {",
        "  local REPLY pid start_time",
        "  sleep 30 >/dev/null 2>&1 &!",
        "  pid=$!",
        '  zeno-read-process-start-time "$pid"',
        '  start_time="$REPLY"',
        '  ZENO_PID="$pid"',
        "  ZENO_PID_START_TIME=other",
        '  case "$2" in',
        '    recorded) print -r -- "$pid $start_time" >"$ZENO_SOCK.pid" ;;',
        '    recorded-reused) print -r -- "$pid other" >"$ZENO_SOCK.pid" ;;',
        '    cached) ZENO_PID_START_TIME="$start_time" ;;',
        "    cached-reused) ;;",
        "    empty-record)",
        '      : >"$ZENO_SOCK.pid"',
        '      ZENO_PID_START_TIME="$start_time"',
        "      ;;",
        "  esac",
        '  "$1"',
        "  sleep 0.2",
        '  if kill -0 "$pid" 2>/dev/null; then',
        '    kill -KILL "$pid"',
        "    print -rn -- alive",
        "  else",
        "    print -rn -- killed",
        "  fi",
        "}",
        "for state in recorded recorded-reused cached cached-reused empty-record; do",
        '  zeno-test-print-kv "stop $state" "$(check zeno-stop-server $state)"',
        '  zeno-test-print-kv "reset $state" "$(check zeno-reset-socket-state $state)"',
        "done",
        "",
      ].join("\n");

      const result = await runZshScript(script);
      const parsed = parseNullSeparatedPairs(result.stdout);

      assertEquals(parsed, {
        "stop recorded": "killed",
        "reset recorded": "killed",
        "stop recorded-reused": "alive",
        "reset recorded-reused": "alive",
        "stop cached": "killed",
        "reset cached": "killed",
        "stop cached-reused": "alive",
        "reset cached-reused": "alive",
        "stop empty-record": "killed",
        "reset empty-record": "killed",
      });
    } finally {
      await Deno.remove(tempDir, { recursive: true }).catch(() => undefined);
    }
  });

  const runInTempDir = async (lines: string[]) => {
    const tempDir = await Deno.makeTempDir({ prefix: "zeno-zsh-server-" });

    try {
      const result = await runZshScript([
        "function add-zsh-hook() { :; }",
        ...createZshPrintHelpers(),
        `DIR=${shellQuote(tempDir)}`,
        `fpath=(${shellQuote(ZSH_FUNCTIONS_DIR)} $fpath)`,
        "autoload -Uz zeno-enable-sock",
        `export ZENO_ROOT=${shellQuote(REPO_ROOT)}`,
        `export ZENO_SOCK=${shellQuote(path.join(tempDir, "zeno.sock"))}`,
        `export ZENO_SOCK_DIR=${shellQuote(tempDir)}`,
        "export ZENO_CLIENT_TIMEOUT_SECONDS=5",
        "unset ZENO_SERVER_BIN",
        "zeno-enable-sock",
        // Print whether the process is alive, and kill it.
        "function check-alive() {",
        "  local i",
        "  for i in {1..20}; do",
        '    kill -0 "$1" 2>/dev/null || { print -rn -- no; return }',
        "    sleep 0.05",
        "  done",
        '  kill -KILL "$1"',
        "  print -rn -- yes",
        "}",
        ...lines,
        "",
      ].join("\n"));
      return parseNullSeparatedPairs(result.stdout);
    } finally {
      await Deno.remove(tempDir, { recursive: true }).catch(() => undefined);
    }
  };

  it("does not write or read the PID file through a symbolic link", async () => {
    if (!await hasZsh()) {
      return;
    }

    const parsed = await runInTempDir([
      'print -r -- original >"$DIR/target"',
      // Keep the link in place, as in a directory with the sticky bit.
      "function rm() { :; }",
      'ln -s target "$ZENO_SOCK.pid"',
      'zeno-record-server-pid "$$"',
      'zeno-test-print-kv "TARGET" "$(<"$DIR/target")"',
      "sleep 30 >/dev/null 2>&1 &!",
      "pid=$!",
      'zeno-read-process-start-time "$pid"',
      'print -r -- "$pid $REPLY" >"$DIR/target"',
      "zeno-reset-socket-state",
      'zeno-test-print-kv "ALIVE" "$(check-alive "$pid")"',
    ]);

    assertEquals(parsed, { TARGET: "original", ALIVE: "yes" });
  });

  it("does not block on a FIFO in place of the PID file", async () => {
    if (!await hasZsh()) {
      return;
    }

    const parsed = await runInTempDir([
      "function rm() { :; }",
      'mkfifo "$ZENO_SOCK.pid"',
      'zeno-record-server-pid "$$" &',
      "pid=$!",
      'zeno-test-print-kv "BLOCKED" "$(check-alive "$pid")"',
    ]);

    assertEquals(parsed, { BLOCKED: "no" });
  });

  it("does not connect to an untrusted socket", async () => {
    if (!await hasZsh()) {
      return;
    }

    const parsed = await runInTempDir([
      "zeno-start-server",
      "pid=$ZENO_PID",
      'zeno-test-print-kv "STARTED" "${pid:+yes}"',
      "ZENO_PID=",
      "functions -c zeno-is-socket-dir-trusted saved-check",
      "function zeno-is-socket-dir-trusted() { return 1; }",
      'zeno-test-print-kv "OUTPUT" "$(zeno-client --zeno-mode=pid)"',
      "zeno-set-pid",
      'zeno-test-print-kv "PID" "$ZENO_PID"',
      "functions -c saved-check zeno-is-socket-dir-trusted",
      "zeno-stop-server",
      'zeno-test-print-kv "ALIVE" "$(check-alive "$pid")"',
    ]);

    assertEquals(parsed, { STARTED: "yes", OUTPUT: "", PID: "", ALIVE: "no" });
  });

  it("zeno-set-pid is silent before the server starts", async () => {
    if (!await hasZsh()) {
      return;
    }

    const parsed = await runInTempDir([
      "typeset -gi ZERR_CALLS=0",
      "function TRAPZERR() { (( ++ZERR_CALLS )); }",
      "setopt nounset ksh_arrays",
      'zeno-set-pid 2>"$DIR/stderr"',
      "zeno_status=$?",
      "unsetopt nounset ksh_arrays",
      'zeno-test-print-kv "STATUS" "$zeno_status"',
      'zeno-test-print-kv "ZERR_CALLS" "$ZERR_CALLS"',
      'zeno-test-print-kv "STDERR" "$(<"$DIR/stderr")"',
    ]);

    assertEquals(parsed, { STATUS: "0", ZERR_CALLS: "0", STDERR: "" });
  });

  it("trusts its own directory with no_case_glob and an unreadable parent", async () => {
    if (!await hasZsh()) {
      return;
    }

    const parsed = await runInTempDir([
      "setopt no_case_glob",
      'mkdir -p "$DIR/parent/dir"',
      'chmod 311 "$DIR/parent"',
      'ZENO_SOCK="$DIR/parent/dir/zeno.sock"',
      "zeno-is-socket-dir-trusted",
      "zeno_status=$?",
      'chmod 700 "$DIR/parent"',
      'zeno-test-print-kv "STATUS" "$zeno_status"',
    ]);

    assertEquals(parsed, { STATUS: "0" });
  });

  it("keeps the files in an untrusted directory", async () => {
    if (!await hasZsh()) {
      return;
    }

    const parsed = await runInTempDir([
      ': >"$ZENO_SOCK"',
      ': >"$ZENO_SOCK.pid"',
      "function zeno-is-socket-dir-trusted() { return 1; }",
      "zeno-reset-socket-state",
      "zeno-stop-server",
      'zeno-test-print-kv "FILES" "$(cd "$DIR" && print -r -- zeno.*)"',
    ]);

    assertEquals(parsed, { FILES: "zeno.sock zeno.sock.pid" });
  });

  it("keeps the files of another user in a trusted directory", async () => {
    if (!await hasZsh()) {
      return;
    }

    // Only root can change the owner of the files.
    if (!await isRoot()) {
      return;
    }

    const parsed = await runInTempDir([
      "zmodload zsh/net/socket",
      'zsocket -l "$ZENO_SOCK"',
      'print -r -- "1 1" >"$ZENO_SOCK.pid"',
      'chown 12345 "$ZENO_SOCK" "$ZENO_SOCK.pid"',
      ...createServerBin(': >"$ZENO_SOCK.started"'),
      "autoload -Uz zeno-call-client-and-fallback",
      "function zeno() { print -rn -- cli; }",
      'zeno-test-print-kv "OUTPUT" "$(zeno-call-client-and-fallback)"',
      'zeno-record-server-pid "$$"',
      "zeno-stop-server",
      'zeno-test-print-kv "FILES" "$(cd "$DIR" && print -r -- zeno.*)"',
      'zeno-test-print-kv "RECORD" "$(<"$ZENO_SOCK.pid")"',
    ]);

    assertEquals(parsed, {
      OUTPUT: "cli",
      FILES: "zeno.sock zeno.sock.pid",
      RECORD: "1 1",
    });
  });

  it("does not start a server when another user owns the PID file", async () => {
    if (!await hasZsh()) {
      return;
    }

    // Only root can change the owner of the file.
    if (!await isRoot()) {
      return;
    }

    const parsed = await runInTempDir([
      'print -r -- "1 1" >"$ZENO_SOCK.pid"',
      'chown 12345 "$ZENO_SOCK.pid"',
      "zeno-start-server",
      'zeno-test-print-kv "STATUS" "$?"',
      'zeno-test-print-kv "FILES" "$(cd "$DIR" && print -r -- zeno.*)"',
      "zeno-stop-server",
      'zeno-test-print-kv "RECORD" "$(<"$ZENO_SOCK.pid")"',
    ]);

    assertEquals(parsed, {
      STATUS: "1",
      FILES: "zeno.sock.pid",
      RECORD: "1 1",
    });
  });

  it("replaces the files of root in its own directory", async () => {
    if (!await hasZsh()) {
      return;
    }

    // Only root can create the files and then switch to another user.
    if (!await isRoot()) {
      return;
    }

    const parsed = await runInTempDir([
      ': >"$ZENO_SOCK"',
      'print -r -- "1 1" >"$ZENO_SOCK.pid"',
      ...createServerBin(': >"$ZENO_SOCK.started"'),
      'chown 12345 "$DIR"',
      "(",
      "  UID=12345",
      "  function sleep() { command sleep 0.01; }",
      "  zeno-start-server 2>/dev/null",
      ")",
      "[[ -e $ZENO_SOCK.started ]] && started=yes",
      "[[ -e $ZENO_SOCK ]] || removed=yes",
      'zeno-test-print-kv "STARTED" "$started"',
      'zeno-test-print-kv "REMOVED" "$removed"',
    ]);

    assertEquals(parsed, { STARTED: "yes", REMOVED: "yes" });
  });

  it("keeps the recorded PID when the server replies with an error", async () => {
    if (!await hasZsh()) {
      return;
    }

    const parsed = await runInTempDir([
      "zmodload zsh/net/socket",
      'zsocket -l "$ZENO_SOCK"',
      'print -r -- "1 1" >"$ZENO_SOCK.pid"',
      "function zeno-client() { print -r -- $'failure\\nlimit reached'; }",
      "zeno-set-pid",
      'zeno-test-print-kv "PID" "$ZENO_PID"',
      'zeno-test-print-kv "RECORD" "$(<"$ZENO_SOCK.pid")"',
    ]);

    assertEquals(parsed, { PID: "", RECORD: "1 1" });
  });

  it("waits for a slow server instead of replacing it", async () => {
    if (!await hasZsh()) {
      return;
    }

    const parsed = await runInTempDir([
      ...createServerBin(
        'echo start >>"$ZENO_SOCK.log"',
        // Wait for the first request to fail, for up to 10 seconds.
        "i=0",
        'while [ ! -e "$ZENO_SOCK.go" ] && [ $i -lt 200 ]; do',
        "  sleep 0.05; i=$((i + 1))",
        "done",
        'exec "$ZENO_ROOT/bin/zeno-server"',
      ),
      "autoload -Uz zeno-call-client-and-fallback",
      "function zeno() { print -rn -- cli; }",
      // Shorten the wait for the socket.
      "function sleep() { command sleep 0.01; }",
      "request=(zeno-call-client-and-fallback --zeno-mode=pid)",
      'zeno-test-print-kv "FIRST" "$($request 2>/dev/null)"',
      "unfunction sleep",
      ': >"$ZENO_SOCK.go"',
      "pid=$($request 2>/dev/null)",
      "[[ $pid == <1-> ]] && answered=yes",
      'zeno-test-print-kv "ANSWERED" "$answered"',
      'zeno-test-print-kv "LOG" "$(<"$ZENO_SOCK.log")"',
      "zeno-stop-server",
      'zeno-test-print-kv "ALIVE" "$(check-alive "$pid")"',
    ]);

    assertEquals(parsed, {
      FIRST: "cli",
      ANSWERED: "yes",
      LOG: "start",
      ALIVE: "no",
    });
  });

  it("replaces a server that does not create its socket for too long", async () => {
    if (!await hasZsh()) {
      return;
    }

    const parsed = await runInTempDir([
      "command sleep 30 >/dev/null 2>&1 &!",
      "pid=$!",
      'zeno-record-server-pid "$pid" starting',
      'touch -t 202001010000 "$ZENO_SOCK.pid"',
      "zeno-start-server",
      'zeno-test-print-kv "STARTED" "${ZENO_PID:+yes}"',
      'zeno-test-print-kv "ALIVE" "$(check-alive "$pid")"',
      "zeno-stop-server",
    ]);

    assertEquals(parsed, { STARTED: "yes", ALIVE: "no" });
  });

  it("replaces a running server that has lost its socket", async () => {
    if (!await hasZsh()) {
      return;
    }

    const parsed = await runInTempDir([
      "zeno-start-server",
      "pid=$ZENO_PID",
      'rm "$ZENO_SOCK"',
      "zeno-start-server",
      '[[ $ZENO_PID == <1-> && $ZENO_PID != "$pid" ]] && replaced=yes',
      'zeno-test-print-kv "REPLACED" "$replaced"',
      'zeno-test-print-kv "ALIVE" "$(check-alive "$pid")"',
      "zeno-stop-server",
    ]);

    assertEquals(parsed, { REPLACED: "yes", ALIVE: "no" });
  });

  it("does not treat a zombie as a running process", async () => {
    // Only Linux has /proc.
    if (!await hasZsh() || Deno.build.os !== "linux") {
      return;
    }

    const parsed = await runInTempDir([
      // `sleep` does not reap the child that it inherits. The child exits after
      // `exec`, because `sh` could reap it before that.
      `sh -c ${
        shellQuote(
          '(while read -r c </proc/$$/comm && [ "$c" != sleep ]; do :; done) & ' +
            'echo $! >"$1"; exec sleep 2',
        )
      } sh "$DIR/pid" >/dev/null 2>&1 &!`,
      "for i in {1..50}; do",
      '  { pid="$(<"$DIR/pid")"; stat="$(</proc/$pid/stat)" } 2>/dev/null',
      '  [[ $stat == *") Z "* ]] && break',
      "  sleep 0.02",
      "done",
      'kill -0 "$pid" && exists=yes',
      'zeno-read-process-start-time "$pid" && running=yes',
      'zeno-test-print-kv "EXISTS" "$exists"',
      'zeno-test-print-kv "RUNNING" "$running"',
    ]);

    assertEquals(parsed, { EXISTS: "yes", RUNNING: "" });
  });

  it("stops the previous server when started again", async () => {
    if (!await hasZsh()) {
      return;
    }

    const parsed = await runInTempDir([
      "zeno-start-server",
      "recorded=$ZENO_PID",
      "zeno-start-server",
      "unrecorded=$ZENO_PID",
      'rm "$ZENO_SOCK.pid"',
      "ZENO_PID=",
      "zeno-start-server",
      'zeno-test-print-kv "STARTED" "${ZENO_PID:+yes}"',
      'zeno-test-print-kv "RECORDED" "$(check-alive "$recorded")"',
      'zeno-test-print-kv "UNRECORDED" "$(check-alive "$unrecorded")"',
      "zeno-stop-server",
    ]);

    assertEquals(parsed, { STARTED: "yes", RECORDED: "no", UNRECORDED: "no" });
  });

  it("stops a server that replaced the recorded one when started again", async () => {
    if (!await hasZsh()) {
      return;
    }

    const parsed = await runInTempDir([
      "zeno-start-server",
      "old=$ZENO_PID",
      'kill -KILL "$old"',
      'check-alive "$old" >/dev/null',
      'rm "$ZENO_SOCK"',
      // Start a server without updating ZENO_PID and the PID file.
      'nohup "$ZENO_ROOT/bin/zeno-server" >/dev/null 2>&1 &!',
      "for i in {1..50}; do [[ -S $ZENO_SOCK ]] && break; sleep 0.1; done",
      "pid=$(zeno-client --zeno-mode=pid)",
      '[[ $pid == <1-> && $ZENO_PID == "$old" ]] && replaced=yes',
      "zeno-start-server",
      'zeno-test-print-kv "REPLACED" "$replaced"',
      'zeno-test-print-kv "ALIVE" "$(check-alive "$pid")"',
      "zeno-stop-server",
    ]);

    assertEquals(parsed, { REPLACED: "yes", ALIVE: "no" });
  });

  it("keeps REPLY of the caller", async () => {
    if (!await hasZsh()) {
      return;
    }

    const parsed = await runInTempDir([
      "typeset -g REPLY=user",
      "typeset -ga reply=(user)",
      "autoload -Uz zeno-call-client-and-fallback",
      "zeno-call-client-and-fallback --zeno-mode=pid >/dev/null",
      "zeno-set-pid",
      'zeno-test-print-kv "STARTED" "${ZENO_PID:+yes}"',
      "zeno-start-server",
      "zeno-reset-socket-state",
      "zeno-start-server",
      "zeno-stop-server",
      'zeno-test-print-kv "REPLY" "$REPLY"',
      'zeno-test-print-kv "ARRAY" "$reply"',
    ]);

    assertEquals(parsed, { STARTED: "yes", REPLY: "user", ARRAY: "user" });
  });

  it("creates a private socket directory", async () => {
    if (!await hasZsh()) {
      return;
    }

    const parsed = await runInTempDir([
      "umask 000",
      'ZENO_SOCK="$DIR/sub/zeno.sock"',
      "zeno-start-server",
      "zeno-stop-server",
      "zmodload -F zsh/stat b:zstat",
      'zeno-test-print-kv "MODE" "$(zstat -o +mode "$DIR/sub")"',
    ]);

    assertEquals(parsed, { MODE: "040700" });
  });

  it("keeps unrelated files when ZENO_SOCK is empty", async () => {
    if (!await hasZsh()) {
      return;
    }

    const parsed = await runInTempDir([
      "zeno-start-server",
      "pid=$ZENO_PID",
      'zeno-test-print-kv "STARTED" "${pid:+yes}"',
      'cd "$DIR"',
      "print -r -- original >.pid",
      "unset ZENO_SOCK",
      "zeno-set-pid",
      "zeno-stop-server",
      "zeno-reset-socket-state",
      'zeno-test-print-kv "FILE" "$(<.pid)"',
      'zeno-test-print-kv "ALIVE" "$(check-alive "$pid")"',
    ]);

    assertEquals(parsed, { STARTED: "yes", FILE: "original", ALIVE: "no" });
  });

  it("stops an unresponsive server with a custom IFS", async () => {
    if (!await hasZsh()) {
      return;
    }

    const parsed = await runInTempDir([
      "IFS=$'\\n'",
      "zeno-start-server",
      "pid=$ZENO_PID",
      'zeno-test-print-kv "STARTED" "${pid:+yes}"',
      'kill -STOP "$pid"',
      "zeno-reset-socket-state",
      'zeno-test-print-kv "ALIVE" "$(check-alive "$pid")"',
    ]);

    assertEquals(parsed, { STARTED: "yes", ALIVE: "no" });
  });

  it("stops the server when its start time cannot be read", async () => {
    if (!await hasZsh()) {
      return;
    }

    const parsed = await runInTempDir([
      "function zeno-read-process-start-time() { REPLY=; return 1; }",
      "zeno-start-server",
      "pid=$ZENO_PID",
      'zeno-test-print-kv "STARTED" "${pid:+yes}"',
      "zeno-stop-server",
      'zeno-test-print-kv "ALIVE" "$(check-alive "$pid")"',
    ]);

    assertEquals(parsed, { STARTED: "yes", ALIVE: "no" });
  });

  it("stops a server run as a child of ZENO_SERVER_BIN", async () => {
    if (!await hasZsh()) {
      return;
    }

    const parsed = await runInTempDir([
      ...createServerBin('"$ZENO_ROOT/bin/zeno-server" & wait'),
      // Simulate a timeout of the PID request on startup.
      "functions -c zeno-set-pid saved-set-pid",
      "function zeno-set-pid() { :; }",
      "zeno-start-server",
      "functions -c saved-set-pid zeno-set-pid",
      "pid=$(zeno-client --zeno-mode=pid)",
      "zeno-read-server-record",
      '[[ $pid != "$reply[1]" ]] && differs=yes',
      "zeno-stop-server",
      'zeno-test-print-kv "DIFFERS" "$differs"',
      'zeno-test-print-kv "ALIVE" "$(check-alive "$pid")"',
    ]);

    assertEquals(parsed, { DIFFERS: "yes", ALIVE: "no" });
  });

  // Runs a shell with a running server, and a child shell that enables the
  // socket, sends a request and stops its server.
  const runNestedShells = async (
    options: {
      parentSetup?: string[];
      childSetup?: string[];
      childCommand?: string;
    } = {},
  ) => {
    // TMPDIR of macOS is too long for a socket path in a subdirectory.
    const tempDir = await Deno.makeTempDir({
      dir: "/tmp",
      prefix: "zeno-zsh-nested-",
    });

    try {
      const enableLines = [
        "function add-zsh-hook() { :; }",
        `fpath=(${shellQuote(ZSH_FUNCTIONS_DIR)} $fpath)`,
        "autoload -Uz zeno-enable-sock",
        "zeno-enable-sock",
      ];
      const childScript = [
        ...createZshPrintHelpers(),
        ...(options.childSetup ?? []),
        ...enableLines,
        'zeno-test-print-kv "CHILD_SOCK" "$ZENO_SOCK"',
        'zeno-test-print-kv "CHILD_SOCK_DIR" "$ZENO_SOCK_DIR"',
        'zeno-test-print-kv "CHILD_SHELL_PID" "$$"',
        'zeno-test-print-kv "CHILD_SERVER_PID" "$(zeno-client --zeno-mode=pid)"',
        "zeno-stop-server",
        "",
      ].join("\n");

      const script = [
        ...createZshPrintHelpers(),
        `export ZENO_ROOT=${shellQuote(REPO_ROOT)}`,
        `export XDG_RUNTIME_DIR=${shellQuote(tempDir)}`,
        "export ZENO_CLIENT_TIMEOUT_SECONDS=5",
        "unset ZENO_SOCK ZENO_SOCK_DIR ZENO_SERVER_BIN",
        "unset ZENO_GENERATED_SOCK ZENO_GENERATED_SOCK_DIR ZENO_GENERATED_SOCK_OWNER",
        ...(options.parentSetup ?? []),
        ...enableLines,
        "zeno-start-server",
        'zeno-test-print-kv "SOCK" "$ZENO_SOCK"',
        'zeno-test-print-kv "SOCK_DIR" "$ZENO_SOCK_DIR"',
        'zeno-test-print-kv "UID" "$UID"',
        'zeno-test-print-kv "SHELL_PID" "$$"',
        'zeno-test-print-kv "SERVER_PID" "$(zeno-client --zeno-mode=pid)"',
        `${options.childCommand ?? "zsh -fc"} ${shellQuote(childScript)}`,
        'zeno-test-print-kv "SERVER_PID_AFTER" "$(zeno-client --zeno-mode=pid)"',
        "zeno-stop-server",
        "",
      ].join("\n");

      const result = await runZshScript(script);
      return { tempDir, parsed: parseNullSeparatedPairs(result.stdout) };
    } finally {
      await Deno.remove(tempDir, { recursive: true }).catch(() => undefined);
    }
  };

  it("child shell does not stop the server of its parent", async () => {
    if (!await hasZsh()) {
      return;
    }

    const { tempDir, parsed } = await runNestedShells();

    assert(parsed.SERVER_PID !== "");
    assertEquals(parsed.SERVER_PID_AFTER, parsed.SERVER_PID);
    assertEquals(parsed.CHILD_SERVER_PID, "");
    assertEquals(path.dirname(parsed.SOCK_DIR), tempDir);
    assertEquals(
      parsed.CHILD_SOCK,
      path.join(parsed.SOCK_DIR, `zeno-${parsed.CHILD_SHELL_PID}.sock`),
    );
  });

  it("child shell regenerates an inherited socket directory", async () => {
    if (!await hasZsh()) {
      return;
    }

    // The runtime directory differs when the child shell runs as another user.
    const { tempDir, parsed } = await runNestedShells({
      childSetup: ['export XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR/other"'],
    });

    assertEquals(
      path.dirname(parsed.CHILD_SOCK_DIR),
      path.join(tempDir, "other"),
    );
    assertEquals(path.dirname(parsed.CHILD_SOCK), parsed.CHILD_SOCK_DIR);
  });

  it("child shell uses a short socket directory when TMPDIR is long", async () => {
    if (!await hasZsh()) {
      return;
    }

    const { parsed } = await runNestedShells({
      childSetup: [
        "unset XDG_RUNTIME_DIR",
        `export TMPDIR=/tmp/${"x".repeat(100)}`,
      ],
    });

    assertEquals(parsed.CHILD_SOCK_DIR, `/tmp/zeno-${parsed.UID}`);
    assertEquals(
      parsed.CHILD_SOCK,
      `/tmp/zeno-${parsed.UID}/zeno-${parsed.CHILD_SHELL_PID}.sock`,
    );
  });

  it("child shell keeps a socket directory set by the user", async () => {
    if (!await hasZsh()) {
      return;
    }

    const { tempDir, parsed } = await runNestedShells({
      parentSetup: ['export ZENO_SOCK_DIR="$XDG_RUNTIME_DIR/custom"'],
    });

    assertEquals(parsed.CHILD_SOCK_DIR, path.join(tempDir, "custom"));
    assertEquals(
      parsed.CHILD_SOCK,
      path.join(tempDir, "custom", `zeno-${parsed.CHILD_SHELL_PID}.sock`),
    );
    assert(parsed.SERVER_PID !== "");
    assertEquals(parsed.SERVER_PID_AFTER, parsed.SERVER_PID);
  });

  for (const setBy of ["parentSetup", "childSetup"]) {
    it(`child shell keeps a socket path set by the user in ${setBy}`, async () => {
      if (!await hasZsh()) {
        return;
      }

      const { tempDir, parsed } = await runNestedShells({
        [setBy]: ['export ZENO_SOCK="$XDG_RUNTIME_DIR/custom.sock"'],
      });

      assertEquals(parsed.CHILD_SOCK, path.join(tempDir, "custom.sock"));
    });
  }

  it("keeps the generated paths when enabled again in the same shell", async () => {
    if (!await hasZsh()) {
      return;
    }

    // zeno-smart-history-selection enables the socket on every use.
    const { parsed } = await runNestedShells({
      childCommand: "eval",
      childSetup: ['export XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR/other"'],
    });

    assert(parsed.SERVER_PID !== "");
    assertEquals(parsed.CHILD_SOCK, parsed.SOCK);
    assertEquals(parsed.CHILD_SERVER_PID, parsed.SERVER_PID);
  });

  it("exec zsh reuses the running server", async () => {
    if (!await hasZsh()) {
      return;
    }

    const { parsed } = await runNestedShells({
      childCommand: "exec zsh -fc",
      childSetup: ['export XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR/other"'],
    });

    assert(parsed.SERVER_PID !== "");
    assertEquals(parsed.CHILD_SHELL_PID, parsed.SHELL_PID);
    assertEquals(parsed.CHILD_SOCK, parsed.SOCK);
    assertEquals(parsed.CHILD_SERVER_PID, parsed.SERVER_PID);
  });

  // Prints the socket directory that a new shell generates.
  const generateSocketDir = async (
    lines: string[],
    command = "",
    childLines: string[] = [],
  ): Promise<{ tempDir: string; parsed: Record<string, string> }> => {
    // TMPDIR of macOS is too long for a socket path in a subdirectory.
    const tempDir = await Deno.makeTempDir({
      dir: "/tmp",
      prefix: "zeno-zsh-dir-",
    });

    try {
      const result = await runZshScript([
        `DIR=${shellQuote(tempDir)}`,
        "unset ZENO_SOCK ZENO_SOCK_DIR XDG_RUNTIME_DIR TMPDIR",
        "unset ZENO_GENERATED_SOCK ZENO_GENERATED_SOCK_DIR ZENO_GENERATED_SOCK_OWNER",
        ...lines,
        `${command} zsh -fc ${
          shellQuote([
            ...createZshPrintHelpers(),
            "function add-zsh-hook() { :; }",
            `fpath=(${shellQuote(ZSH_FUNCTIONS_DIR)} $fpath)`,
            "autoload -Uz zeno-enable-sock",
            "zeno-enable-sock 2>/dev/null",
            'zeno-test-print-kv "UID" "$UID"',
            'zeno-test-print-kv "SOCK_DIR" "$ZENO_SOCK_DIR"',
            ...childLines,
          ].join("\n"))
        }`,
        "",
      ].join("\n"));
      return { tempDir, parsed: parseNullSeparatedPairs(result.stdout) };
    } finally {
      await Deno.chmod(tempDir, 0o700);
      await Deno.remove(tempDir, { recursive: true }).catch(() => undefined);
    }
  };

  it("measures the length of the socket path in bytes", async () => {
    if (!await hasZsh()) {
      return;
    }

    const { parsed } = await generateSocketDir([
      "export LC_ALL=C.UTF-8",
      `export TMPDIR="$DIR/${"あ".repeat(25)}"`,
    ]);

    assertEquals(parsed.SOCK_DIR, `/tmp/zeno-${parsed.UID}`);
  });

  it("connects to the longest generated socket path", async () => {
    if (!await hasZsh()) {
      return;
    }

    const maxLength = Deno.build.os === "linux" ? 106 : 102;
    // `exec` keeps the PID, so the length of the socket path is known.
    const createLines = (length: number) => [
      'suffix="/zeno-$UID/zeno-$$.sock"',
      "DIR=/tmp",
      `export TMPDIR="$DIR/\${(l:$(( ${length} - $#DIR - 1 - $#suffix ))::x:):-}"`,
    ];

    const longest = await generateSocketDir(
      [
        ...createLines(maxLength),
        `export ZENO_ROOT=${
          shellQuote(REPO_ROOT)
        } ZENO_CLIENT_TIMEOUT_SECONDS=5`,
        "unset ZENO_SERVER_BIN",
      ],
      "exec",
      [
        "zeno-start-server",
        'zeno-test-print-kv "LENGTH" "$#ZENO_SOCK"',
        'zeno-test-print-kv "SERVER" "${$(zeno-client --zeno-mode=pid):+running}"',
        "zeno-stop-server",
        'rm -rf "$TMPDIR"',
      ],
    );
    assertEquals(longest.parsed.LENGTH, `${maxLength}`);
    assertEquals(longest.parsed.SERVER, "running");

    const tooLong = await generateSocketDir(
      createLines(maxLength + 1),
      "exec",
    );
    assertEquals(tooLong.parsed.SOCK_DIR, `/tmp/zeno-${tooLong.parsed.UID}`);
  });

  it("does not use a runtime directory of another user", async () => {
    if (!await hasZsh()) {
      return;
    }

    // Root can write to any directory, so change the owner instead.
    const deny = await isRoot()
      ? 'chown 12345 "$DIR/run"'
      : 'chmod 500 "$DIR/run"';
    const { tempDir, parsed } = await generateSocketDir([
      'mkdir -m 700 "$DIR/run" "$DIR/tmp"',
      deny,
      // The directory may not exist yet.
      'export XDG_RUNTIME_DIR="$DIR/run/new" TMPDIR="$DIR/tmp/new"',
    ]);

    assertEquals(
      parsed.SOCK_DIR,
      path.join(tempDir, "tmp/new", `zeno-${parsed.UID}`),
    );
  });

  it("does not use a file in place of the socket directory", async () => {
    if (!await hasZsh()) {
      return;
    }

    const { tempDir, parsed } = await generateSocketDir([
      'mkdir -m 700 "$DIR/run" "$DIR/tmp"',
      ': >"$DIR/run/zeno-$UID"',
      'chmod 700 "$DIR/run/zeno-$UID"',
      'export XDG_RUNTIME_DIR="$DIR/run" TMPDIR="$DIR/tmp"',
    ]);

    assertEquals(
      parsed.SOCK_DIR,
      path.join(tempDir, "tmp", `zeno-${parsed.UID}`),
    );
  });

  it("uses its own socket directory in a runtime directory that it cannot write to", async () => {
    if (!await hasZsh()) {
      return;
    }

    const { tempDir, parsed } = await generateSocketDir([
      'mkdir -m 700 "$DIR/zeno-$UID"',
      'chmod 500 "$DIR"',
      'export XDG_RUNTIME_DIR="$DIR"',
    ]);

    assertEquals(parsed.SOCK_DIR, path.join(tempDir, `zeno-${parsed.UID}`));
  });

  it("regenerates the socket path when exec changes the user", async () => {
    if (!await hasZsh()) {
      return;
    }

    // Only root can switch to another user.
    if (!await isRoot() || Deno.build.os !== "linux") {
      return;
    }

    const { parsed } = await generateSocketDir([
      "function add-zsh-hook() { :; }",
      `fpath=(${shellQuote(ZSH_FUNCTIONS_DIR)} $fpath)`,
      "autoload -Uz zeno-enable-sock",
      "zeno-enable-sock",
    ], "exec setpriv --reuid 12345 --regid 12345 --clear-groups");

    assertEquals(parsed.UID, "12345");
    assertEquals(parsed.SOCK_DIR, "/tmp/zeno-12345");
  });

  it("stops the server only when the main shell exits", async () => {
    if (!await hasZsh()) {
      return;
    }

    const parsed = await runInTempDir([
      "unfunction add-zsh-hook",
      "autoload -Uz add-zsh-hook",
      "zeno-enable-sock",
      "zeno-start-server",
      "pid=$ZENO_PID",
      "( exit 0 )",
      ": $(false || exit 1)",
      'kill -0 "$pid" 2>/dev/null && subshell=alive',
      'zeno-test-print-kv "AFTER_SUBSHELL" "$subshell"',
      "function zeno-test-check() {",
      '  zeno-test-print-kv "AFTER_EXIT" "$(check-alive "$pid")"',
      "}",
      "add-zsh-hook zshexit zeno-test-check",
      "exit 0",
    ]);

    assertEquals(parsed, { AFTER_SUBSHELL: "alive", AFTER_EXIT: "no" });
  });

  it("keeps the server when a zpty exits", async () => {
    if (!await hasZsh()) {
      return;
    }

    const parsed = await runInTempDir([
      "unfunction add-zsh-hook",
      "autoload -Uz add-zsh-hook",
      "zeno-enable-sock",
      "zeno-start-server",
      "pid=$ZENO_PID",
      "zmodload zsh/zpty",
      "zpty worker 'exit 0'",
      // Wait for the exit, for up to 10 seconds.
      "for i in {1..200}; do",
      "  zpty -t worker 2>/dev/null || break",
      "  sleep 0.05",
      "done",
      'zeno-test-print-kv "EXITED" "$(( i < 200 ))"',
      'zeno-test-print-kv "ALIVE" "$(check-alive "$pid")"',
      "zeno-stop-server",
    ]);

    assertEquals(parsed, { EXITED: "1", ALIVE: "yes" });
  });

  // Runs the history picker with a stub of fzf, and collects its commands.
  const runHistoryPicker = async (setup: string[]) =>
    await runInTempDir([
      "print -r -- '#!/bin/sh' >$DIR/fzf",
      'print -r -- \'printf "%s\\n" "$@" >"$DIR/args"; exit 1\' >>$DIR/fzf',
      "chmod +x $DIR/fzf",
      "export DIR",
      // The widget uses a non-ASCII delimiter.
      "export LC_ALL=C.UTF-8",
      "unset ZENO_DISABLE_SOCK",
      'ZENO_HISTORY_FZF_COMMAND_CACHE=("$DIR/fzf")',
      "function zle() { :; }",
      ...setup,
      "autoload -Uz " +
      shellQuote(
        path.join(
          REPO_ROOT,
          "shells/zsh/widgets/zeno-smart-history-selection",
        ),
      ),
      "zeno-smart-history-selection",
      'args="$(<"$DIR/args")"',
      // fzf-tmux runs the commands with the environment of the tmux server.
      "typeset -a calls=(${(M)${(f)args}:#*(zeno-history-client|smart-history-(scope|delete))*})",
      'typeset -a passed=(${(M)calls:#*"env -u ZENO_DISABLE_SOCK ZENO_SOCK=$ZENO_SOCK "*})',
      'typeset -a disabled=(${(M)calls:#*"env ZENO_DISABLE_SOCK=1 "*})',
      'zeno-test-print-kv "CALLS" "$#calls"',
      'zeno-test-print-kv "PASSED" "$#passed"',
      'zeno-test-print-kv "DISABLED" "$#disabled"',
      'zeno-test-print-kv "SERVER" "${$(zeno-client --zeno-mode=pid):+running}"',
      "zeno-stop-server",
    ]);

  it("history picker starts the server and passes its path", async () => {
    if (!await hasZsh()) {
      return;
    }

    assertEquals(await runHistoryPicker([]), {
      CALLS: "4",
      PASSED: "4",
      DISABLED: "0",
      SERVER: "running",
    });
  });

  it("history picker waits for a server that is still starting", async () => {
    if (!await hasZsh()) {
      return;
    }

    const parsed = await runHistoryPicker([
      ...createServerBin(
        // Fail if the picker replaces the first server.
        '[ ! -e "$ZENO_SOCK.started" ] || exit 1',
        ': >"$ZENO_SOCK.started"',
        // Wait for the first start to time out, for up to 10 seconds.
        "i=0",
        'while [ ! -e "$ZENO_SOCK.go" ] && [ $i -lt 200 ]; do',
        "  sleep 0.05; i=$((i + 1))",
        "done",
        "sleep 1",
        'exec "$ZENO_ROOT/bin/zeno-server"',
      ),
      // Shorten the wait for the socket.
      "function sleep() { command sleep 0.01; }",
      "zeno-start-server 2>/dev/null",
      "unfunction sleep",
      ': >"$ZENO_SOCK.go"',
    ]);

    assertEquals(parsed, {
      CALLS: "4",
      PASSED: "4",
      DISABLED: "0",
      SERVER: "running",
    });
  });

  it("history picker keeps a busy server", async () => {
    if (!await hasZsh()) {
      return;
    }

    const parsed = await runHistoryPicker([
      ...createServerBin(
        // Fail if the picker replaces the first server.
        '[ ! -e "$ZENO_SOCK.started" ] || exit 1',
        ': >"$ZENO_SOCK.started"',
        'exec "$ZENO_ROOT/bin/zeno-server"',
      ),
      "zeno-start-server",
      "ZENO_CLIENT_TIMEOUT_SECONDS=1",
      'kill -STOP "$ZENO_PID"',
      // Resume the server when fzf opens.
      'fzf=("${(@f)$(<"$DIR/fzf")}")',
      'print -rl -- "$fzf[1]" "kill -CONT $ZENO_PID" "$fzf[2]" >"$DIR/fzf"',
    ]);

    assertEquals(parsed, {
      CALLS: "4",
      PASSED: "4",
      DISABLED: "0",
      SERVER: "running",
    });
  });

  for (
    const [name, setup] of [
      ["the socket is disabled", ["export ZENO_DISABLE_SOCK=1"]],
      ["the server cannot start", [
        "function sleep() { :; }",
        ...createServerBin("exit 1"),
      ]],
    ] as const
  ) {
    it(`history picker does not use a socket when ${name}`, async () => {
      if (!await hasZsh()) {
        return;
      }

      assertEquals(await runHistoryPicker([...setup]), {
        CALLS: "4",
        PASSED: "0",
        DISABLED: "4",
        SERVER: "",
      });
    });
  }
});
