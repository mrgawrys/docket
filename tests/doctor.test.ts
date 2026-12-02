import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { makeSandbox, type Sandbox } from "./harness";

// A claude home whose plugins registry contains the code-review plugin.
function claudeHome(sb: Sandbox, withPlugin: boolean): string {
  const home = join(sb.tmp, "cchome");
  mkdirSync(join(home, "plugins"), { recursive: true });
  const plugins = withPlugin
    ? { "code-review@claude-plugins-official": [{ scope: "user" }] }
    : {};
  writeFileSync(
    join(home, "plugins", "installed_plugins.json"),
    JSON.stringify({ version: 2, plugins }),
  );
  return home;
}

// A HOME whose ~/.claude carries the registry — the fallback doctor falls back
// to when claude_config_dir is absent or empty.
function homeWithClaude(sb: Sandbox, withPlugin: boolean): string {
  const home = join(sb.tmp, "fakehome");
  mkdirSync(join(home, ".claude", "plugins"), { recursive: true });
  writeFileSync(
    join(home, ".claude", "plugins", "installed_plugins.json"),
    JSON.stringify({
      version: 2,
      plugins: withPlugin
        ? { "code-review@claude-plugins-official": [{ scope: "user" }] }
        : {},
    }),
  );
  return home;
}

test("doctor: all checks green → exit 0, one ✓ per check", () => {
  const sb = makeSandbox();
  sb.gitInitDemo();
  sb.writeConfig({
    orgs: ["testorg"],
    repos: { "testorg/demo": sb.demoRepo },
    claude_config_dir: claudeHome(sb, true),
    gh_account: "workacct",
  });
  const r = sb.run(["doctor"]);
  expect(r.code).toBe(0);
  expect(r.out.match(/✓/g)?.length).toBe(13);
  expect(r.out).not.toContain("✗");
  expect(r.out).toContain("code-review plugin");
  expect(r.out).toContain("✓ runs can call docket back:");
});

test("doctor: gh_account not set → that check is not run", () => {
  const sb = makeSandbox();
  sb.gitInitDemo();
  sb.writeConfig({
    orgs: ["testorg"],
    repos: { "testorg/demo": sb.demoRepo },
    claude_config_dir: claudeHome(sb, true),
  });
  const r = sb.run(["doctor"]);
  expect(r.code).toBe(0);
  expect(r.out.match(/✓/g)?.length).toBe(12);
});

test("doctor: missing config → ✗ with a seeded config to edit, later checks skipped, exit 1", () => {
  const sb = makeSandbox();
  rmSync(join(sb.configDir, "config.json"));
  const r = sb.run(["doctor"]);
  expect(r.code).toBe(1);
  expect(r.out).toContain("✗");
  expect(r.out).toContain("fill in");
  expect(r.out).toContain("skipped");
  expect(r.out).not.toContain("✓");
  expect(existsSync(join(sb.configDir, "config.json"))).toBe(true);
});

test("doctor: the seeded starter config is reported broken, not green", () => {
  const sb = makeSandbox();
  sb.gitInitDemo();
  rmSync(join(sb.configDir, "config.json"));
  expect(sb.run(["doctor"]).code).toBe(1); // seeds it, then stops
  // second run: the shape is valid, so only a placeholder check keeps doctor
  // honest — otherwise it green-lights a poller aimed at "your-github-org"
  const r = sb.run(["doctor"]);
  expect(r.code).toBe(1);
  expect(r.out).toContain("starter placeholders");
});

test("doctor: an empty claude_config_dir still finds the plugin registry", () => {
  const sb = makeSandbox();
  sb.gitInitDemo();
  // the seeded config ships claude_config_dir: "" — reading it as a path
  // reports an installed plugin missing on every fresh install
  sb.writeConfig({
    orgs: ["testorg"],
    repos: { "testorg/demo": sb.demoRepo },
    claude_config_dir: "",
  });
  const r = sb.run(["doctor"], { HOME: homeWithClaude(sb, true) });
  expect(r.out).toContain("✓ code-review plugin installed");
});

test("doctor: the pre-rename poller still being loaded is a ✗", () => {
  const sb = makeSandbox();
  sb.gitInitDemo();
  sb.writeConfig({
    orgs: ["testorg"],
    repos: { "testorg/demo": sb.demoRepo },
    claude_config_dir: claudeHome(sb, true),
  });
  const loaded = join(sb.tmp, "bin", "launchctl-loaded");
  writeFileSync(loaded, "#!/usr/bin/env bash\nexit 0\n");
  chmodSync(loaded, 0o755);
  const r = sb.run(["doctor"], { LAUNCHCTL_BIN: loaded });
  expect(r.code).toBe(1);
  expect(r.out).toContain("old poller still loaded");
});

test("doctor: repo path missing or not a git repo → ✗ names the path", () => {
  const sb = makeSandbox();
  const gone = join(sb.tmp, "no-such-clone");
  sb.writeConfig({
    orgs: ["testorg"],
    repos: { "testorg/demo": gone },
    claude_config_dir: claudeHome(sb, true),
  });
  const r = sb.run(["doctor"]);
  expect(r.code).toBe(1);
  expect(r.out).toContain(gone);
  expect(r.out).toContain("✗");
});

test("doctor: gh auth status fails → ✗ with gh auth login hint", () => {
  const sb = makeSandbox();
  sb.gitInitDemo();
  sb.writeConfig({
    orgs: ["testorg"],
    repos: { "testorg/demo": sb.demoRepo },
    claude_config_dir: claudeHome(sb, true),
  });
  const r = sb.run(["doctor"], { GH_AUTH_STATUS_FAIL: "1" });
  expect(r.code).toBe(1);
  expect(r.out).toContain("gh auth login");
});

test("doctor: pinned gh_account token unresolvable → ✗ names the account", () => {
  const sb = makeSandbox();
  sb.gitInitDemo();
  sb.writeConfig({
    orgs: ["testorg"],
    repos: { "testorg/demo": sb.demoRepo },
    claude_config_dir: claudeHome(sb, true),
    gh_account: "workacct",
  });
  const r = sb.run(["doctor"], { GH_AUTH_TOKEN_FAIL: "1" });
  expect(r.code).toBe(1);
  expect(r.out).toContain("workacct");
});

test("doctor: claude binary not runnable → ✗ mentions claude", () => {
  const sb = makeSandbox();
  sb.gitInitDemo();
  sb.writeConfig({
    orgs: ["testorg"],
    repos: { "testorg/demo": sb.demoRepo },
    claude_config_dir: claudeHome(sb, true),
  });
  const r = sb.run(["doctor"], { CLAUDE_BIN: join(sb.tmp, "no-such-claude") });
  expect(r.code).toBe(1);
  expect(r.out).toMatch(/✗.*claude/);
});

test("doctor: claude logged out → ✗ with a login hint for that config dir", () => {
  const sb = makeSandbox();
  sb.gitInitDemo();
  const home = claudeHome(sb, true);
  sb.writeConfig({
    orgs: ["testorg"],
    repos: { "testorg/demo": sb.demoRepo },
    claude_config_dir: home,
  });
  const r = sb.run(["doctor"], { CLAUDE_LOGGED_OUT: "1" });
  expect(r.code).toBe(1);
  expect(r.out).toContain(`✗ claude auth: not logged in (${home})`);
  expect(r.out).toContain(`CLAUDE_CONFIG_DIR=${home} claude auth login`);
});

test("doctor: a claude without --name → ✗, since every run would fail to start", () => {
  const sb = makeSandbox();
  sb.gitInitDemo();
  const ok = sb.run(["doctor"]);
  expect(ok.out).toContain("✓ claude: names its sessions (--name)");
  const r = sb.run(["doctor"], { CLAUDE_NO_NAME_FLAG: "1" });
  expect(r.code).toBe(1);
  expect(r.out).toContain("✗ claude: too old for --name");
});

test("doctor: code-review plugin missing → ✗ with install one-liner", () => {
  const sb = makeSandbox();
  sb.gitInitDemo();
  sb.writeConfig({
    orgs: ["testorg"],
    repos: { "testorg/demo": sb.demoRepo },
    claude_config_dir: claudeHome(sb, false),
  });
  const r = sb.run(["doctor"]);
  expect(r.code).toBe(1);
  expect(r.out).toContain(
    "claude plugin install code-review@claude-plugins-official",
  );
});

test("doctor: reports the winning opener per verb", () => {
  const sb = makeSandbox();
  sb.gitInitDemo();
  sb.writeConfig({
    orgs: ["testorg"],
    repos: { "testorg/demo": sb.demoRepo },
    claude_config_dir: claudeHome(sb, true),
    openers: { diff: [{ cmd: ["git", "diff", "{base}...{head}"] }] },
  });
  const r = sb.run(["doctor"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("✓ opener diff: git diff {base}...{head}");
  expect(r.out).toMatch(/✓ opener shell: \S+/);
});

test("doctor: an opener chain with nothing on PATH → ✗ names the candidates", () => {
  const sb = makeSandbox();
  sb.gitInitDemo();
  sb.writeConfig({
    orgs: ["testorg"],
    repos: { "testorg/demo": sb.demoRepo },
    claude_config_dir: claudeHome(sb, true),
    openers: {
      diff: [{ cmd: ["nope-not-installed", "{base}"] }, { cmd: ["also-not"] }],
    },
  });
  const r = sb.run(["doctor"]);
  expect(r.code).toBe(1);
  expect(r.out).toContain(
    "✗ opener diff: none of nope-not-installed, also-not",
  );
  expect(r.out).toContain('"openers" in config.json');
});

test("doctor: extra_allowed_tools configured → ✓ reports how many", () => {
  const sb = makeSandbox();
  sb.gitInitDemo();
  sb.writeConfig({
    orgs: ["testorg"],
    repos: { "testorg/demo": sb.demoRepo },
    claude_config_dir: claudeHome(sb, true),
    extra_allowed_tools: ["Bash(bun test:*)", "Skill(my-review)"],
  });
  const r = sb.run(["doctor"]);
  expect(r.code).toBe(0);
  expect(r.out).toMatch(/✓.*extra allowed tools: 2/);
});

test("doctor: prints the effective ignore_dirty_paths — default, configured, or none", () => {
  const sb = makeSandbox();
  sb.gitInitDemo();
  const cfg = {
    orgs: ["testorg"],
    repos: { "testorg/demo": sb.demoRepo },
    claude_config_dir: claudeHome(sb, true),
  };
  sb.writeConfig(cfg);
  expect(sb.run(["doctor"]).out).toMatch(
    /✓.*ignore dirty paths \(default\): \*\*\/pnpm-lock\.yaml .*\*\*\/Gemfile\.lock/,
  );
  sb.writeConfig({ ...cfg, ignore_dirty_paths: ["docs/plans/**"] });
  const set = sb.run(["doctor"]);
  expect(set.out).toMatch(/✓.*ignore dirty paths: docs\/plans\/\*\*$/m);
  expect(set.out).not.toContain("pnpm-lock");
  sb.writeConfig({ ...cfg, ignore_dirty_paths: [] });
  expect(sb.run(["doctor"]).out).toMatch(/✓.*ignore dirty paths: none/);
});

test("doctor: a blank extras entry fails for either key", () => {
  const sb = makeSandbox();
  sb.gitInitDemo();
  sb.writeConfig({
    orgs: ["testorg"],
    repos: { "testorg/demo": sb.demoRepo },
    claude_config_dir: claudeHome(sb, true),
    extra_allowed_tools: ["Bash(bun test:*)", " "],
    extra_receive_allowed_tools: [""],
  });
  const r = sb.run(["doctor"]);
  expect(r.code).toBe(1);
  expect(r.out).toMatch(/✗.*extra_allowed_tools has a blank entry/);
  expect(r.out).toMatch(/✗.*extra_receive_allowed_tools has a blank entry/);
  expect(r.out).not.toMatch(/✓.*extra allowed tools/);
});

test("doctor: claude_env configured → ✓ names the variables", () => {
  const sb = makeSandbox();
  sb.gitInitDemo();
  sb.writeConfig({
    orgs: ["testorg"],
    repos: { "testorg/demo": sb.demoRepo },
    claude_config_dir: claudeHome(sb, true),
    claude_env: { CLAUDE_BASH_WATCHDOG_SECONDS: "0" },
  });
  const r = sb.run(["doctor"]);
  expect(r.code).toBe(0);
  expect(r.out).toMatch(/✓.*claude env extras: CLAUDE_BASH_WATCHDOG_SECONDS/);
});

test("doctor: managed-only permission rules with dontAsk → ✗ pointing at auto", () => {
  const sb = makeSandbox();
  sb.gitInitDemo();
  const home = claudeHome(sb, true);
  writeFileSync(
    join(home, "remote-settings.json"),
    JSON.stringify({ allowManagedPermissionRulesOnly: true }),
  );
  sb.writeConfig({
    orgs: ["testorg"],
    repos: { "testorg/demo": sb.demoRepo },
    claude_config_dir: home,
  });
  let r = sb.run(["doctor"]);
  expect(r.code).toBe(1);
  expect(r.out).toMatch(/✗ permission mode: dontAsk denies every tool call/);
  expect(r.out).toContain('"permission_mode": "auto"');

  sb.writeConfig({
    orgs: ["testorg"],
    repos: { "testorg/demo": sb.demoRepo },
    claude_config_dir: home,
    permission_mode: "auto",
  });
  r = sb.run(["doctor"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("✓ permission mode: auto");
});

test("doctor: malformed extra_allowed_tools fails the config check", () => {
  const sb = makeSandbox();
  sb.gitInitDemo();
  sb.writeConfig({
    orgs: ["testorg"],
    repos: { "testorg/demo": sb.demoRepo },
    extra_allowed_tools: "Bash(bun test:*)",
  });
  const r = sb.run(["doctor"]);
  expect(r.code).toBe(1);
  expect(r.out).toMatch(/✗.*config/);
  expect(r.out).toContain("extra_allowed_tools");
});

// A registry with the code-review plugin plus any extra plugin keys.
function claudeHomeWith(sb: Sandbox, ...extra: string[]): string {
  const home = join(sb.tmp, "cchome-extra");
  mkdirSync(join(home, "plugins"), { recursive: true });
  const plugins: Record<string, unknown> = {
    "code-review@claude-plugins-official": [{ scope: "user" }],
  };
  for (const k of extra) plugins[k] = [{ scope: "user" }];
  writeFileSync(
    join(home, "plugins", "installed_plugins.json"),
    JSON.stringify({ version: 2, plugins }),
  );
  return home;
}

test("doctor: a Skill(plugin:name) entry with the plugin installed is a ✓", () => {
  const sb = makeSandbox();
  sb.gitInitDemo();
  sb.writeConfig({
    orgs: ["testorg"],
    repos: { "testorg/demo": sb.demoRepo },
    claude_config_dir: claudeHomeWith(sb, "dev-skills@acme-marketplace"),
    extra_allowed_tools: ["Skill(dev-skills:blast-radius)", "Bash(node:*)"],
  });
  const r = sb.run(["doctor"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("✓ plugin for Skill(dev-skills:blast-radius)");
});

test("doctor: a Skill(plugin:name) entry without the plugin fails naming it", () => {
  const sb = makeSandbox();
  sb.gitInitDemo();
  sb.writeConfig({
    orgs: ["testorg"],
    repos: { "testorg/demo": sb.demoRepo },
    claude_config_dir: claudeHomeWith(sb),
    extra_allowed_tools: ["Skill(dev-skills:blast-radius)"],
  });
  const r = sb.run(["doctor"]);
  expect(r.code).toBe(1);
  expect(r.out).toContain("'dev-skills' not found");
  // docket cannot know the marketplace, so the hint asks for it
  expect(r.out).toContain("claude plugin install dev-skills@<marketplace>");
});

test("doctor: a bare Skill(foo) entry is skipped — no line either way", () => {
  const sb = makeSandbox();
  sb.gitInitDemo();
  sb.writeConfig({
    orgs: ["testorg"],
    repos: { "testorg/demo": sb.demoRepo },
    claude_config_dir: claudeHomeWith(sb),
    extra_allowed_tools: ["Skill(my-local-skill)"],
  });
  const r = sb.run(["doctor"]);
  expect(r.code).toBe(0);
  expect(r.out).not.toContain("plugin for Skill(my-local-skill)");
});

test("doctor: custom review_prompt without /code-review → plugin not required", () => {
  const sb = makeSandbox();
  sb.gitInitDemo();
  sb.writeConfig({
    orgs: ["testorg"],
    repos: { "testorg/demo": sb.demoRepo },
    claude_config_dir: claudeHome(sb, false),
    review_prompt: "Review this PR carefully and summarize the risks.",
  });
  const r = sb.run(["doctor"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("not required");
  expect(r.out).not.toContain(
    "claude plugin install code-review@claude-plugins-official",
  );
});

test("doctor: custom review_prompt that keeps /code-review still requires the plugin", () => {
  const sb = makeSandbox();
  sb.gitInitDemo();
  sb.writeConfig({
    orgs: ["testorg"],
    repos: { "testorg/demo": sb.demoRepo },
    claude_config_dir: claudeHome(sb, false),
    review_prompt: "Please run /code-review {number} and be thorough.",
  });
  const r = sb.run(["doctor"]);
  expect(r.code).toBe(1);
  expect(r.out).toContain(
    "claude plugin install code-review@claude-plugins-official",
  );
});

test("doctor: blank review_prompt → ✗ telling the user to remove or fill it", () => {
  const sb = makeSandbox();
  sb.gitInitDemo();
  sb.writeConfig({
    orgs: ["testorg"],
    repos: { "testorg/demo": sb.demoRepo },
    claude_config_dir: claudeHome(sb, true),
    review_prompt: "   ",
  });
  const r = sb.run(["doctor"]);
  expect(r.code).toBe(1);
  expect(r.out).toMatch(/✗.*review_prompt/);
});

test("doctor: receive_enabled needs no plugin — the default task is plain words", () => {
  const sb = makeSandbox();
  sb.gitInitDemo();
  sb.writeConfig({
    orgs: ["testorg"],
    repos: { "testorg/demo": sb.demoRepo },
    claude_config_dir: claudeHome(sb, true),
    receive_enabled: true,
  });
  const r = sb.run(["doctor"]);
  expect(r.code).toBe(0);
  expect(r.out).not.toContain("receive-code-review");
});

test("doctor: receive keys are checked even with receive_enabled off", () => {
  const sb = makeSandbox();
  sb.gitInitDemo();
  // `docket receive` and R ignore receive_enabled, so a broken receive config
  // is broken whether or not the automatic path is on
  sb.writeConfig({
    orgs: ["testorg"],
    repos: { "testorg/demo": sb.demoRepo },
    claude_config_dir: claudeHome(sb, true),
    receive_prompt: "   ",
    extra_receive_allowed_tools: ["Skill(dev-skills:fixer)"],
  });
  const r = sb.run(["doctor"]);
  expect(r.code).toBe(1);
  expect(r.out).toMatch(/✗.*receive_prompt is set but blank/);
  expect(r.out).toContain("'dev-skills' not found");
});

test("doctor: a config with no receive keys says nothing about receive", () => {
  const sb = makeSandbox();
  sb.gitInitDemo();
  sb.writeConfig({
    orgs: ["testorg"],
    repos: { "testorg/demo": sb.demoRepo },
    claude_config_dir: claudeHome(sb, true),
  });
  const r = sb.run(["doctor"]);
  expect(r.code).toBe(0);
  // the callback line prints docket's own path, which may name a checkout
  const lines = r.out
    .split("\n")
    .filter((l) => !l.includes("call docket back"));
  expect(lines.join("\n")).not.toContain("receive");
});

test("doctor: blank receive_prompt and receive Skill() entries are checked", () => {
  const sb = makeSandbox();
  sb.gitInitDemo();
  sb.writeConfig({
    orgs: ["testorg"],
    repos: { "testorg/demo": sb.demoRepo },
    claude_config_dir: claudeHomeWith(sb),
    receive_enabled: true,
    receive_prompt: "   ",
    extra_receive_allowed_tools: ["Skill(dev-skills:fixer)"],
  });
  const r = sb.run(["doctor"]);
  expect(r.code).toBe(1);
  expect(r.out).toMatch(/✗.*receive_prompt is set but blank/);
  expect(r.out).toContain("'dev-skills' not found");
});

test("doctor: a wildcard inside a :* rule fails with the glob form to use", () => {
  const sb = makeSandbox();
  sb.gitInitDemo();
  sb.writeConfig({
    orgs: ["testorg"],
    repos: { "testorg/demo": sb.demoRepo },
    claude_config_dir: claudeHome(sb, true),
    extra_allowed_tools: ["Bash(bun test:*)"],
    extra_receive_allowed_tools: ["Bash(gh api repos/*/pulls/*/files:*)"],
  });
  const r = sb.run(["doctor"]);
  expect(r.code).toBe(1);
  expect(r.out).not.toContain("bun test:*) never matches");
  expect(r.out).toMatch(
    /✗.*extra_receive_allowed_tools: Bash\(gh api repos\/\*\/pulls\/\*\/files:\*\) never matches/,
  );
  expect(r.out).toContain("Bash(gh api repos/*/pulls/*/files *)");
});

test("doctor: a hook that isn't executable fails, an executable one passes", () => {
  const sb = makeSandbox();
  sb.gitInitDemo();
  sb.writeConfig({
    orgs: ["testorg"],
    repos: { "testorg/demo": sb.demoRepo },
    claude_config_dir: claudeHome(sb, true),
  });
  const dir = join(sb.configDir, "hooks");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "opened"), "#!/bin/sh\n");
  chmodSync(join(dir, "opened"), 0o755);
  writeFileSync(join(dir, "merged"), "#!/bin/sh\n");
  writeFileSync(join(dir, "notes.md"), "not a hook");
  const r = sb.run(["doctor"]);
  expect(r.code).toBe(1);
  expect(r.out).toContain("✓ hook: opened");
  expect(r.out).toContain("✗ hook: merged is not executable");
  expect(r.out).not.toContain("notes.md");
});
