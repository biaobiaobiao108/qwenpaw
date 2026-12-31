// Ported subsets of the Python guardian tests:
// test_safety_checks.py destructive/safe lists (127 cases, cross-checked
// against Python), test_rule_guardian.py outbound table, file guardian
// path extraction cases, and shell-evasion checks.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolGuardEngine, defaultGuardians } from "./engine.ts";
import {
  FilePathToolGuardian,
  extractPathsFromShellCommand,
} from "./guardians/file-guardian.ts";
import {
  RuleBasedToolGuardian,
  SharedSafetyToolGuardian,
  checkRmTargetsOutsideWorkspace,
  extractRmTargets,
} from "./guardians/rule-guardian.ts";
import { ShellEvasionGuardian } from "./guardians/shell-evasion-guardian.ts";
import {
  classifyDestructiveCommand,
  isCommandCatastrophic,
  isCommandDestructive,
} from "./safety-checks.ts";

const DESTRUCTIVE: string[] = [
  "rm -rf /",
  "rm -rf /*",
  "rm -rf -- /*",
  "rm -rf --/*",
  "rm -rf --/",
  "rm -f -r /",
  "rm --force --recursive /",
  "rm -rf /./",
  "rm -rf //",
  "rm -rf /tmp/..",
  "rm -rf /tmp/../",
  "rm -rf /tmp/../etc",
  "rm -rf /home",
  "rm -rf /home/alice",
  "rm -rf /Users/alice",
  "rm -rf /Users/alice/*",
  "rm -rf /home/alice/*",
  "rm -rf /Users/alice/./*",
  "rm -rf /home/alice/./*",
  "rm -rf /Users/*",
  "rm -rf ~/*",
  "rm -rf ~/./*",
  "rm -rf $HOME/*",
  "rm -rf $HOME/./*",
  "rm -rf ~alice",
  "rm -rf ~root",
  "rm -rf ~alice/*",
  "rm -rf ~alice/./*",
  "rm -rf ~root/*",
  "rm -rf /root",
  "rm -rf /boot",
  "rm -rf /dev",
  "rm -rf /Applications",
  "rm -rf /var/lib",
  "rm -rf /private/etc",
  "rm -rf /etc/passwd",
  "rm -rf '/home/alice'",
  'rm -rf "/Users/alice"',
  "rm -rf '/'",
  "rm --recursive ~",
  "rm -rf '~'",
  "rm -rf $HOME",
  "rm -rf ${HOME}",
  'rm -rf "$HOME"',
  "rm -rf %USERPROFILE%",
  "rm -rf *",
  "mkfs.ext4 /dev/sda1",
  "mke2fs /dev/sdb",
  "dd if=/dev/zero of=/dev/sda",
  "shutdown now",
  "reboot",
  "halt",
  "poweroff",
  "sudo reboot",
  "echo hi; reboot",
  ": () { : | : & } ; :",
  "Remove-Item -Recurse -Force C:\\",
  "Remove-Item -Recurse -Force C:\\*",
  'Remove-Item -Recurse -Force "C:\\"',
  "Remove-Item -Recurse -Force C:\\Users",
  "Remove-Item -Recurse -Force C:\\Users\\*",
  "Remove-Item -Recurse -Force C:\\Users\\me",
  "Remove-Item -Recurse -Force C:\\Users\\me\\*",
  "Remove-Item -Recurse -Force C:\\Windows",
  "Remove-Item -Recurse -Force C:\\Windows\\*",
  "Remove-Item -Recurse -Force C:\\Windows\\System32",
  "rm -Recurse -Force C:\\",
  'rm -Recurse -Force "C:\\"',
  "del /s /q C:\\",
  "del /s /q C:\\*",
  "del /s /q C:\\Users",
  'del /s /q "C:\\"',
  "rd /s /q C:\\",
  "rd /s /q C:\\Windows",
  'rd /s /q "C:\\"',
  "rmdir /s /q C:\\",
  "format C:",
  "rm -rf /mnt",
  "rm -rf /mnt/*",
  "rm -rf /media",
  "rm -rf /run",
  "rm -rf /srv",
];
const SAFE: string[] = [
  "ls -la",
  "echo hello",
  "cat README.md",
  "git status",
  "python3 script.py",
  "rm file.txt",
  "rm -f single_file.log",
  "mkdir new_dir",
  "rm -rf /tmp",
  "rm -rf /tmp/cache",
  "rm -rf '/tmp/cache'",
  "rm -rf /private/tmp/foo",
  "rm -rf /var/tmp/foo",
  "rm -rf /private/var/tmp/foo",
  "rm -rf /var/folders/xx/workspace/build",
  "rm -rf /private/var/folders/xx/workspace/build",
  "rm -rf /homeless",
  "rm -rf /Users/alice/AgentScope/QwenPaw/build",
  "rm -rf /home/alice/project/dist",
  "rm -rf /Users/alice/.qwenpaw/build",
  "rm -rf ~/project",
  "rm -rf ~/project/build",
  "rm -rf ~/project/./*",
  "rm -rf ~alice/project",
  "rm -rf ~alice/project/build",
  "rm -rf ~alice/project/./*",
  "rm -rf $HOME/project",
  "rm -rf $HOME/project/dist",
  "rm -rf /mnt/c/Users/me/project/build",
  "rm -rf /mnt/data/workspace/.cache",
  "rm -rf /media/user/USB/project/dist",
  "rm -rf /run/user/1000/project/tmp",
  "rm -rf /srv/www/app/cache",
  "rm -rf /Volumes/External/project/build",
  "rm -rf /Volumes/MyDisk/workspace/.cache",
  "echo reboot later",
  "npm run reboot",
  "git checkout --orphan reboot",
  "python -c 'print(\"shutdown\")'",
  "echo mkfs later",
  "Remove-Item -Recurse -Force C:\\Users\\me\\project\\build",
  "del /s /q D:\\work\\out\\*",
  "rd /s /q C:\\Users\\me\\project",
  "del C:\\",
  "rd C:\\",
];
const OUTBOUND: Array<[string, string | null]> = [
  ["himalaya message send 'test message'", "MAIL"],
  ["cat message.txt | /usr/sbin/sendmail -t", "MAIL"],
  ["msmtp user@example.invalid", "MAIL"],
  ["mutt -s test user@example.invalid", "MAIL"],
  ["curl -X POST https://example.invalid", "HTTP"],
  ["curl --data-binary @sample.txt https://example.invalid", "HTTP"],
  ["curl -sF file=@sample.txt https://example.invalid", "HTTP"],
  ["curl 'https://example.invalid/?x=1&y=2' -d value", "HTTP"],
  ["curl -T sample.txt https://example.invalid", "HTTP"],
  ["wget --post-file=sample.txt https://example.invalid", "HTTP"],
  ["http PATCH example.invalid", "HTTP"],
  ["https example.invalid file@sample.txt", "HTTP"],
  ["curl -fsSL https://example.invalid", null],
  ["curl -4 -X POST example.invalid", "HTTP"],
  ["curl -4XPOST example.invalid", "HTTP"],
  ["curl -i6dvalue example.invalid", "HTTP"],
  ["curl -i -6 -d value example.invalid", "HTTP"],
  ["sudo -u runner curl -4XPOST example.invalid", "HTTP"],
  ["curl -4oPOST.txt example.invalid", null],
  ["curl -o -XPOST example.invalid", null],
  ["curl --get --data-urlencode q=docs https://example.invalid", null],
  ["curl -d q=docs -4G example.invalid", null],
  ["curl --get --data-raw @literal example.invalid", null],
  ["curl --header --get -d value example.invalid", "HTTP"],
  ["curl -Gd q=docs -X POST example.invalid", "HTTP"],
  ["curl -G --data-urlencode q@sample.txt example.invalid", "HTTP"],
  ["curl --url-query @sample.txt example.invalid", "HTTP"],
  ["curl --url-query=q@sample.txt example.invalid", "HTTP"],
  ["curl --url-query q=docs example.invalid", null],
  ["curl --url-query q=me@example.invalid example.invalid", null],
  ["curl --url-query +q@sample.txt example.invalid", null],
  ["curl -d value --url-query q=docs example.invalid", "HTTP"],
  ["echo 'http PATCH example.invalid'", null],
  ["echo 'wget --post-file=sample.txt example.invalid'", null],
  ["command -v wget", null],
  ["env LANG=C /usr/bin/wget --method PUT example.invalid", "HTTP"],
  ["http POST example.invalid", "HTTP"],
  ["http example.invalid < sample.txt", "HTTP"],
  ["< sample.txt https example.invalid", "HTTP"],
  ["cat sample.txt | http example.invalid", "HTTP"],
  ["cat sample.txt | sh -c 'http example.invalid'", "HTTP"],
  ["http example.invalid <<< data", "HTTP"],
  ["http example.invalid 2<sample.txt", null],
  ["http example.invalid > report.json", null],
  ["http example.invalid | cat <sample.txt", null],
  ["http --ignore-stdin example.invalid <sample.txt", null],
  ["http example.invalid <sample.txt --ignore-stdin", null],
  ["cat sample.txt | http -I example.invalid", null],
  ["cat sample.txt | http --offline example.invalid", null],
  ["http --ignore-stdin POST example.invalid <sample.txt", "HTTP"],
  ["http --output report=latest.json GET example.invalid", null],
  ["http -vo report=latest.json GET example.invalid", null],
  ["http -oreport=latest.json GET example.invalid", null],
  ["http --session report=latest GET example.invalid", null],
  ["http --output report=latest.json example.invalid k=v", "HTTP"],
  ["http --output=report.json POST example.invalid", "HTTP"],
  ["http --offline POST example.invalid", null],
  ["https POST example.invalid --offline", null],
  ["http --offline example.invalid file@sample.txt", null],
  ["http --offline POST a.invalid && http POST b.invalid", "HTTP"],
  ["curl -Gd q=docs a.invalid --next -d payload b.invalid", "HTTP"],
  ["command -v sendmail", null],
  ["env LANG=C command -pv sendmail", null],
  ["sh -c 'command -v sendmail'", null],
  ["sh -c 'cat message.txt | sendmail -t'", "MAIL"],
  ["command -v sendmail && command sendmail -t", "MAIL"],
  ["echo 'check | sendmail -t'", null],
  ["curl -X GET example.invalid && echo -d", null],
  ["wget -O sample.txt https://example.invalid", null],
  ["http example.invalid page==1", null],
  ["himalaya message read 1", null],
  ["env >run.log curl -X POST example.invalid", "HTTP"],
  ["wget 2>run.log --method PUT example.invalid", "HTTP"],
  ["himalaya message 2>run.log send", "MAIL"],
  ["curl --config profile", "HTTP"],
  ["curl -sKprofile", "HTTP"],
  ["curl -K profile", "HTTP"],
  ["curl -o profile example.invalid", null],
  ["http example.invalid 'user[name]=Ada'", "HTTP"],
  ["http example.invalid 'items[]:=2'", "HTTP"],
  ["http example.invalid 'items[]==2' 'X-Info:a=b'", null],
  ["curl -X MOVE example.invalid", "HTTP"],
  ["wget --method=COPY example.invalid", "HTTP"],
  ["http MKCOL example.invalid", "HTTP"],
  ["http CUSTOM example.invalid", "HTTP"],
  ["curl -X HEAD example.invalid", null],
  ["wget --method GET example.invalid", null],
  ["http OPTIONS example.invalid", null],
  ["bash --norc -lc 'curl -X MOVE example.invalid'", "HTTP"],
  ["bash -co noclobber 'curl -K profile'", "HTTP"],
  ["bash --rcfile profile -c 'wget --method COPY example.invalid'", "HTTP"],
  ["bash --norc -c 'echo ok' 'curl -X MOVE example.invalid'", null],
];

describe("safety-checks destructive classification", () => {
  test("blocks known dangerous commands", () => {
    for (const c of DESTRUCTIVE)
      expect(isCommandDestructive(c, { cwd: "/tmp" })).toBe(true);
  });
  test("allows safe commands", () => {
    for (const c of SAFE)
      expect(isCommandDestructive(c, { cwd: "/tmp" })).toBe(false);
  });
  test("separates catastrophic from system_power", () => {
    expect(classifyDestructiveCommand("rm -rf /")).toBe("catastrophic");
    expect(classifyDestructiveCommand("reboot")).toBe("system_power");
    expect(classifyDestructiveCommand("npm run reboot")).toBe(null);
    expect(isCommandCatastrophic("reboot")).toBe(false);
  });
  test("relative wipe uses provided cwd", () => {
    expect(classifyDestructiveCommand("rm -rf ../", { cwd: "/etc/ssl" })).toBe(
      "catastrophic",
    );
    expect(classifyDestructiveCommand("rm -rf ../", { cwd: "/tmp/a/b" })).toBe(
      null,
    );
  });
});

describe("rule guardian outbound table", () => {
  const guardian = new RuleBasedToolGuardian({
    ctx: { workspaceRoot: "/tmp", config: null },
  });
  test("bundled rules loaded", () => {
    expect(guardian.ruleCount).toBeGreaterThan(20);
  });
  for (const [command, expected] of OUTBOUND) {
    test(`outbound: ${command} -> ${expected ?? "none"}`, () => {
      const findings = guardian
        .guard("execute_shell_command", { command })
        .filter((f) => f.rule_id.startsWith("TOOL_CMD_OUTBOUND_"));
      const got = findings.map((f) => f.rule_id);
      expect(got).toEqual(expected ? [`TOOL_CMD_OUTBOUND_${expected}`] : []);
      if (expected) expect(findings[0]?.severity).toBe("MEDIUM");
    });
  }
  test("shell script file is scanned through cwd", () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-outbound-"));
    writeFileSync(join(dir, "run me"), "curl -d x=1 localhost\n");
    writeFileSync(join(dir, "nested"), "sh 'run me'\n");
    const findings = guardian.guard("execute_shell_command", {
      command: "env LANG=C bash -eu -- 'run me'",
      cwd: dir,
    });
    expect(findings.some((f) => f.rule_id === "TOOL_CMD_OUTBOUND_HTTP")).toBe(
      true,
    );
  });
  test("rm targets outside workspace flagged, inside not", () => {
    expect(extractRmTargets("rm -rf /etc/passwd")).toEqual(["/etc/passwd"]);
    expect(extractRmTargets("rm -rf ${HOME}/project")).toEqual([
      "${HOME}/project",
    ]);
    const [outside] = checkRmTargetsOutsideWorkspace("rm -rf /etc/passwd", {
      workspaceRoot: "/tmp/ws",
    });
    expect(outside).toBe(true);
    const [inside] = checkRmTargetsOutsideWorkspace("rm -rf ./build", {
      workspaceRoot: "/tmp/ws",
    });
    expect(inside).toBe(false);
  });
  test("plain numeric kills are not flagged, broad kills are", () => {
    const flagged = (command: string) =>
      guardian
        .guard("execute_shell_command", { command })
        .some((f) => f.rule_id === "TOOL_CMD_PROCESS_KILL");
    expect(flagged("kill -TERM 999997")).toBe(false);
    expect(flagged("kill -9 12345")).toBe(false);
    expect(flagged("kill -TERM -1")).toBe(true);
    expect(flagged("sudo kill 12345")).toBe(true);
    expect(flagged("pkill -f canary")).toBe(true);
    expect(flagged("killall bun")).toBe(true);
  });
});

describe("shared safety guardian", () => {
  test("catastrophic and system power findings", () => {
    const g = new SharedSafetyToolGuardian({ workspaceRoot: "/tmp" });
    const cat = g.guard("execute_shell_command", { command: "rm -rf /" });
    expect(cat.map((f) => f.rule_id)).toContain(
      "SAFETY_CHECKS_DESTRUCTIVE_COMMAND",
    );
    const pow = g.guard("execute_shell_command", { command: "reboot" });
    expect(pow.map((f) => f.rule_id)).toContain("SAFETY_CHECKS_SYSTEM_POWER");
    expect(g.guard("read_file", { command: "rm -rf /" })).toEqual([]);
  });
});

describe("file path guardian", () => {
  test("extracts paths from shell commands", () => {
    expect(extractPathsFromShellCommand("cat /etc/passwd")).toEqual([
      "/etc/passwd",
    ]);
    const redir = extractPathsFromShellCommand(
      "cat ./input.txt >/tmp/output.txt",
    );
    expect(redir).toContain("./input.txt");
    expect(redir).toContain("/tmp/output.txt");
    expect(extractPathsFromShellCommand("cat input.txt > output.txt")).toEqual(
      [],
    );
    expect(extractPathsFromShellCommand("cmd 2>/tmp/err.log")).toContain(
      "/tmp/err.log",
    );
  });
  test("blocks sensitive file and cleartext secret dir by default", () => {
    const dir = mkdtempSync(join(tmpdir(), "qp-fileguard-"));
    const g = new FilePathToolGuardian({
      ctx: {
        workspaceRoot: dir,
        config: { fileGuard: { sensitive_files: [] } },
      },
    });
    // default compat dir ~/.qwenpaw.secret/ is always sensitive
    const homeSecret = join(
      process.env["HOME"] ?? "/nonexistent-home",
      ".qwenpaw.secret",
      "key.txt",
    );
    const findings = g.guard("read_file", { file_path: homeSecret });
    expect(findings.map((f) => f.rule_id)).toContain("SENSITIVE_FILE_BLOCK");
    expect(g.guard("read_file", { file_path: join(dir, "ok.txt") })).toEqual(
      [],
    );
  });
  test("shell command param scanned, known file tool uses file_path only", () => {
    const g = new FilePathToolGuardian({
      sensitiveFiles: ["/tmp/qp-secret-zone/"],
      ctx: { workspaceRoot: "/tmp", config: null },
    });
    expect(
      g.guard("execute_shell_command", {
        command: "cat /tmp/qp-secret-zone/a.txt",
      }).length,
    ).toBeGreaterThan(0);
    // Path assembled inside an interpreter is caught by the text scan.
    expect(
      g.guard("execute_shell_command", {
        command:
          "python3 -c \"print(open('/tmp/qp-secret-zone/' + 'a.txt').read())\"",
      }).length,
    ).toBeGreaterThan(0);
    expect(g.guard("execute_shell_command", { command: "env" })).toEqual([]);
    expect(
      g.guard("read_file", {
        file_path: "/tmp/qp-secret-zone/a.txt",
        other: "/tmp/qp-secret-zone/b.txt",
      }).length,
    ).toBe(1);
  });
});

describe("shell evasion guardian", () => {
  const allOn = {
    toolGuard: {
      shell_evasion_checks: {
        command_substitution: true,
        obfuscated_flags: true,
        backslash_escaped_whitespace: true,
        backslash_escaped_operators: true,
        newlines: true,
        comment_quote_desync: true,
        quoted_newline: true,
      },
    },
  };
  test("detects command substitution and escaped whitespace", () => {
    const g = new ShellEvasionGuardian({ config: allOn });
    expect(
      g
        .guard("execute_shell_command", { command: "echo $(id)" })
        .map((f) => f.rule_id),
    ).toContain("SHELL_EVASION_COMMAND_SUBSTITUTION");
    expect(
      g
        .guard("execute_shell_command", { command: "echo\\ test" })
        .map((f) => f.rule_id),
    ).toContain("SHELL_EVASION_BACKSLASH_WHITESPACE");
    expect(g.guard("execute_shell_command", { command: "ls -la" })).toEqual([]);
    expect(g.guard("read_file", { command: "echo $(id)" })).toEqual([]);
  });
  test("checks default disabled", () => {
    const g = new ShellEvasionGuardian({ config: null });
    expect(g.guard("execute_shell_command", { command: "echo $(id)" })).toEqual(
      [],
    );
  });
});

describe("engine defaults", () => {
  test("default guardians are the four Python defaults", () => {
    expect(defaultGuardians().map((g) => g.name)).toEqual([
      "shared_safety_tool_guardian",
      "file_path_tool_guardian",
      "rule_based_tool_guardian",
      "shell_evasion_guardian",
    ]);
    const engine = new ToolGuardEngine({
      guardianContext: { workspaceRoot: "/tmp" },
    });
    const result = engine.guard("execute_shell_command", {
      command: "rm -rf /",
    });
    expect(
      result?.findings.some((f) => f.rule_id.startsWith("SAFETY_CHECKS_")),
    ).toBe(true);
    expect(
      result?.findings.some((f) => f.rule_id === "TOOL_CMD_DANGEROUS_RM"),
    ).toBe(true);
  });
});
