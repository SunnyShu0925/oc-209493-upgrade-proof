// Published-driver upgrade proof for issue 209460 / PR 209493 (latest-stable baseline ask).
// Installs the PUBLISHED latest stable (2026.11.12) from npm into an isolated
// prefix, seeds settings + data + a real STOPPED legacy node systemd user unit,
// then runs the shipped published updater `openclaw update --yes --json --tag
// <candidate.tgz>` (candidate = PR head build, fixture-relabeled 2026.11.13 via
// the repo's own stampFixtureVersion so the selector sees a real version transition).
// Asserts node-launcher guidance reaches BOTH the final update JSON and the
// saved `openclaw update status --json` lastRun, while settings, seeded data,
// the node service definition and its activation state stay preserved.
// Runs on a GitHub Actions ubuntu-24.04 runner (real systemd user session).
// Usage: node prove-upgrade.mjs [fix]
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

const NODE = process.execPath;
const NPM = "npm";
const ARM = process.argv[2] ?? "fix";
if (ARM !== "fix") throw new Error("only the fix arm is packaged for this proof");
const HARNESS = process.env.GITHUB_WORKSPACE ?? path.dirname(new URL(import.meta.url).pathname);
const SRC = process.env.OPENCLAW_SRC ?? path.join(HARNESS, "openclaw");
const CANDIDATE_TGZ_INPUT = process.env.CANDIDATE_TGZ ?? path.join(HARNESS, "artifacts", "openclaw-fix.tgz");
const EXPECTED_COMMIT = "ad4b1c2c5d4f2b3055b3fa8f83894eeaa6b5a1d0"; // reviewed PR head
const { stampFixtureVersion } = await import(
  pathToFileURL(path.join(SRC, "scripts/e2e/lib/update-first-hop-package-fixtures.mjs")).href
);

const DRIVER_VERSION = "2026.11.12"; // published latest stable at proof time
const CANDIDATE_VERSION = "2026.11.13"; // synthetic fixture relabel (repo mechanism)
const PROFILE = `upg209493${ARM}`;
const UNIT_NAME = `openclaw-node-${PROFILE}.service`;
const GATEWAY_UNIT = `openclaw-gateway-${PROFILE}.service`;
const CELL = path.join("/tmp", `openclaw-209493-upgrade-${ARM}`);
const PREFIX = path.join(CELL, "npm");
const PACKAGE_ROOT = path.join(PREFIX, "lib/node_modules/openclaw");
const realHome = os.homedir();
const STATE = path.join(realHome, `.openclaw-${PROFILE}`);
const TMP = path.join(CELL, "tmp");
const unitDir = path.join(realHome, ".config", "systemd", "user");
const unitPath = path.join(unitDir, UNIT_NAME);
const sha = (b) => createHash("sha256").update(b).digest("hex");
const reload = () => execFileSync("systemctl", ["--user", "daemon-reload"], { stdio: "pipe" });
const isActive = (u) => spawnSync("systemctl", ["--user", "is-active", u], { encoding: "utf8" }).stdout.trim();
const readJson = async (f) => JSON.parse(await fs.readFile(f, "utf8"));
const GUIDANCE = /bypasses the node-host launcher|doctor --fix to repair/i;

async function freePort() {
  const server = net.createServer();
  await new Promise((res, rej) => { server.once("error", rej); server.listen(0, "127.0.0.1", res); });
  const port = server.address().port;
  await new Promise((res) => server.close(res));
  return port;
}

function run(name, bin, args, env, timeoutMs) {
  return spawnSync(bin, args, { env, cwd: CELL, encoding: "utf8", timeout: timeoutMs, maxBuffer: 128 * 1024 * 1024 });
}

await fs.rm(CELL, { recursive: true, force: true });
await fs.mkdir(CELL, { recursive: true, mode: 0o700 });
await fs.chmod(CELL, 0o700);
await fs.mkdir(TMP, { recursive: true, mode: 0o700 });
await fs.rm(STATE, { recursive: true, force: true });
await fs.mkdir(STATE, { recursive: true, mode: 0o700 });
await fs.chmod(STATE, 0o700);

// --- relabel candidate with the repo's own fixture mechanism -----------------
const relabelDir = path.join(CELL, "candidate-relabel");
await fs.mkdir(relabelDir, { recursive: true });
execFileSync("tar", ["-xf", CANDIDATE_TGZ_INPUT, "-C", relabelDir]);
stampFixtureVersion(path.join(relabelDir, "package"), CANDIDATE_VERSION);
const candidateTgz = path.join(CELL, `openclaw-${ARM}-relabeled.tgz`);
execFileSync("tar", ["-czf", candidateTgz, "-C", relabelDir, "package"]);
const candidateBuild = await readJson(path.join(relabelDir, "package/dist/build-info.json"));

const port = await freePort();
const token = "proof-209493-synthetic-token";
const workspace = path.join(CELL, "workspaces", "main");
await fs.mkdir(workspace, { recursive: true });
const markerFile = path.join(workspace, "seeded-data-marker.txt");
const markerBytes = `seeded data for 209460 ${ARM} arm ${new Date().toISOString()}\n`;
await fs.writeFile(markerFile, markerBytes);
const config = {
  gateway: { mode: "local", port, bind: "loopback", auth: { mode: "token", token }, reload: { mode: "off" } },
  plugins: { enabled: false },
  agents: { ownership: "explicit", defaults: { heartbeat: { every: "0m" } }, entries: { main: { workspace } } },
};
const configPath = path.join(STATE, "openclaw.json");
await fs.writeFile(configPath, JSON.stringify(config, null, 2) + "\n");

const env = {
  ...process.env,
  PATH: `${path.join(PREFIX, "bin")}:${path.dirname(NODE)}:${process.env.PATH}`,
  HOME: realHome,
  XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid()}`,
  OPENCLAW_STATE_DIR: STATE,
  OPENCLAW_CONFIG_PATH: configPath,
  OPENCLAW_PROFILE: PROFILE,
  TMPDIR: TMP, TMP: TMP, TEMP: TMP,
  // Leave OPENCLAW_INTERNAL_WORKER_TMPDIR unset, exactly like the official
  // published-driver cell. The updater's managed-service doctor child re-resolves
  // the preferred temp root across the service-env boundary; a custom worker
  // tmpdir set here can be dropped there, so the parent's result path and the
  // child's resolved root diverge ("Unsafe post-install doctor result path").
  // Unset => both sides default to /tmp/openclaw consistently.
  OPENCLAW_NO_ONBOARD: "1",
  OPENCLAW_NO_PROMPT: "1",
  OPENCLAW_SKIP_PROVIDERS: "1",
  OPENCLAW_SKIP_CHANNELS: "1",
  OPENCLAW_DISABLE_BONJOUR: "1",
  CI: "true",
  npm_config_prefix: PREFIX,
  NPM_CONFIG_PREFIX: PREFIX,
  npm_config_cache: path.join(CELL, "npm-cache"),
  npm_config_audit: "false",
  npm_config_fund: "false",
  npm_config_loglevel: "error",
};
delete env.OPENCLAW_NIX_MODE;
delete env.OPENCLAW_HOME;
delete env.OPENCLAW_SYSTEMD_UNIT;
delete env.OPENCLAW_UPDATE_IN_PROGRESS;
delete env.OPENCLAW_UPDATE_POST_INSTALL_DOCTOR_RESULT_PATH;

const out = {
  arm: ARM,
  driverVersion: DRIVER_VERSION,
  candidateVersion: CANDIDATE_VERSION,
  candidateBuild,
  expectedHeadCommit: EXPECTED_COMMIT,
  candidateBuildMatchesHead: candidateBuild?.commit === EXPECTED_COMMIT,
};
const artifacts = {};
let unitBefore = null, activeBefore = null;
try {
  // --- install published latest stable --------------------------------------
  const install = run("install-driver", NPM, ["install", "-g", `openclaw@${DRIVER_VERSION}`, "--no-fund", "--no-audit"], env, 600000);
  artifacts["install-driver"] = { status: install.status, stderr: (install.stderr ?? "").slice(-2000) };
  if (install.status !== 0) throw new Error("driver install failed");
  out.driverInstalledVersion = (await readJson(path.join(PACKAGE_ROOT, "package.json"))).version;

  // --- real stopped legacy node systemd user unit ----------------------------
  // Carry the same identity selectors a real `openclaw node install` writes
  // (resolveNodeServiceIdentityEnvironment). The updater derives its admission /
  // doctor env from the inspected service definition and DROPS any selector the
  // unit does not declare (applyManagedServiceSelectorEnv). Without OPENCLAW_PROFILE
  // here the doctor child falls back to the default profile, looks for the default
  // openclaw-node.service, never finds this profile-suffixed unit, and publishes no
  // node-launcher guidance. Declaring the profile keeps the doctor on this identity.
  const legacyUnit =
    "[Unit]\nDescription=OpenClaw Node Host (legacy upgrade proof fixture)\n[Service]\n" +
    `ExecStart=${NODE} ${PACKAGE_ROOT}/dist/index.js node run --display-name proof\n` +
    'Environment="OPENCLAW_SERVICE_KIND=node"\n' +
    'Environment="OPENCLAW_SERVICE_MARKER=openclaw"\n' +
    `Environment="OPENCLAW_PROFILE=${PROFILE}"\n` +
    `Environment="OPENCLAW_SYSTEMD_UNIT=${UNIT_NAME}"\n` +
    "[Install]\nWantedBy=default.target\n";
  await fs.mkdir(unitDir, { recursive: true });
  await fs.writeFile(unitPath, legacyUnit);
  reload();
  unitBefore = sha(await fs.readFile(unitPath));
  activeBefore = isActive(UNIT_NAME);
  out.unitActiveBefore = activeBefore;

  // --- published updater performs the upgrade --------------------------------
  const bin = path.join(PREFIX, "bin/openclaw");
  const update = run("update", bin, ["update", "--yes", "--json", "--tag", candidateTgz], env, 1200000);
  artifacts["update-stdout"] = update.stdout ?? "";
  artifacts["update-stderr"] = update.stderr ?? "";
  out.updateExitCode = update.status;
  let finalJson = null;
  try { finalJson = JSON.parse((update.stdout ?? "").slice((update.stdout ?? "").indexOf("{"))); } catch { /* captured raw */ }
  out.finalStatus = finalJson?.status;
  out.finalRunId = finalJson?.run?.runId;
  out.afterVersion = finalJson?.after?.version;
  const finalSteps = finalJson?.run?.steps ?? [];
  const finalDoctorWarnings = finalSteps.filter((s) => String(s.step ?? "").startsWith("warning:finalize:doctor")).map((s) => s.detail);
  out.finalDoctorWarnings = finalDoctorWarnings;
  // The guidance is published as a structured run step; match by detail across all
  // steps (the step name is not necessarily warning:finalize:doctor) and record the
  // exact step names so the proof quotes the real publication path.
  const finalGuidanceSteps = finalSteps.filter((s) => GUIDANCE.test(String(s.detail ?? "")));
  out.finalGuidance = finalGuidanceSteps.map((s) => s.detail);
  out.finalGuidanceStepNames = finalGuidanceSteps.map((s) => s.step);
  out.finalPostUpdateDoctor = finalJson?.postUpdate?.doctor ?? null;
  out.finalPostUpdateGuidance = (finalJson?.postUpdate?.doctor?.warnings ?? []).filter((w) => GUIDANCE.test(String(w)));

  // --- saved durable run ------------------------------------------------------
  const status = run("update-status", bin, ["update", "status", "--json"], env, 120000);
  artifacts["update-status-stdout"] = status.stdout ?? "";
  artifacts["update-status-stderr"] = status.stderr ?? "";
  let savedJson = null;
  try { savedJson = JSON.parse((status.stdout ?? "").slice((status.stdout ?? "").indexOf("{"))); } catch { /* captured raw */ }
  const lastRun = savedJson?.lastRun;
  out.savedRunId = lastRun?.runId;
  out.savedPhase = lastRun?.phase;
  out.savedStatus = lastRun?.status;
  const savedSteps = lastRun?.steps ?? [];
  const savedDoctorWarnings = savedSteps.filter((s) => String(s.step ?? "").startsWith("warning:finalize:doctor")).map((s) => s.detail);
  out.savedDoctorWarnings = savedDoctorWarnings;
  const savedGuidanceSteps = savedSteps.filter((s) => GUIDANCE.test(String(s.detail ?? "")));
  out.savedGuidance = savedGuidanceSteps.map((s) => s.detail);
  out.savedGuidanceStepNames = savedGuidanceSteps.map((s) => s.step);
  out.runIdMatches = out.finalRunId != null && out.finalRunId === out.savedRunId;

  // --- preservation -----------------------------------------------------------
  const configAfter = await readJson(configPath);
  out.settingsPreserved =
    configAfter.gateway?.port === port &&
    configAfter.gateway?.auth?.token === token &&
    configAfter.plugins?.enabled === false &&
    configAfter.agents?.entries?.main?.workspace === workspace;
  out.dataPreserved = (await fs.readFile(markerFile, "utf8").catch(() => null)) === markerBytes;
  out.unitDefinitionUnchanged = sha(await fs.readFile(unitPath)) === unitBefore;
  out.unitActiveAfter = isActive(UNIT_NAME);
  out.activationPreserved = out.unitActiveAfter === activeBefore;
  out.installedVersion = (await readJson(path.join(PACKAGE_ROOT, "package.json"))).version;
  out.installedBuild = await readJson(path.join(PACKAGE_ROOT, "dist/build-info.json")).catch(() => null);
  out.installedBuildMatchesHead = out.installedBuild?.commit === EXPECTED_COMMIT;
} finally {
  for (const u of [UNIT_NAME, GATEWAY_UNIT]) {
    spawnSync("systemctl", ["--user", "stop", u], { stdio: "pipe" });
    spawnSync("systemctl", ["--user", "disable", u], { stdio: "pipe" });
    await fs.rm(path.join(unitDir, u), { force: true });
  }
  reload();
}

// --- verdict ------------------------------------------------------------------
const checks = {
  driverIsPublishedLatestStable: out.driverInstalledVersion === DRIVER_VERSION,
  candidateBuildMatchesHead: out.candidateBuildMatchesHead === true,
  updateSucceeded: out.updateExitCode === 0 && out.finalStatus === "ok",
  versionAdvanced: out.afterVersion === CANDIDATE_VERSION && out.installedVersion === CANDIDATE_VERSION,
  installedBuildMatchesHead: out.installedBuildMatchesHead === true,
  finalGuidancePublished: (out.finalGuidance?.length ?? 0) >= 1 || (out.finalPostUpdateGuidance?.length ?? 0) >= 1,
  savedGuidancePublished: (out.savedGuidance?.length ?? 0) >= 1,
  runIdMatches: out.runIdMatches === true,
  savedRunFinished: out.savedPhase === "finished" && out.savedStatus === "succeeded",
  settingsPreserved: out.settingsPreserved === true,
  dataPreserved: out.dataPreserved === true,
  unitDefinitionUnchanged: out.unitDefinitionUnchanged === true,
  activationPreserved: out.activationPreserved === true,
};
const failed = Object.entries(checks).filter(([, ok]) => !ok).map(([k]) => k);
out.checks = checks;
out.verdict = failed.length === 0 ? "PASS" : `FAIL: ${failed.join(", ")}`;

const persist = path.join(HARNESS, "artifacts");
await fs.mkdir(persist, { recursive: true });
await fs.writeFile(path.join(persist, "summary.json"), JSON.stringify(out, null, 2) + "\n");
for (const [name, content] of Object.entries(artifacts)) {
  await fs.writeFile(path.join(persist, `${name}.txt`), typeof content === "string" ? content : JSON.stringify(content, null, 2));
}
await fs.rm(STATE, { recursive: true, force: true }).catch(() => {});
console.log(JSON.stringify(out, null, 2));
console.log(`VERDICT: ${out.verdict}`);
process.exitCode = failed.length === 0 ? 0 : 1;