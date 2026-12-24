// scripts/ci/install-java.sh must fail on a download that does not match the pinned SHA-256, before
// unpacking it or handing it to later steps. A stand-in curl writes a valid archive holding a
// working bin/java, so only the checksum can refuse it; nothing is downloaded.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";

const root = join(import.meta.dirname, "..", "..");
const dir = mkdtempSync(join(tmpdir(), "install-java-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it("fails on a checksum mismatch and installs nothing", () => {
  const javaDir = execFileSync("bash", ["-c", '. scripts/ci/java-pin.sh && printf %s "$java_dir"'], { cwd: root, encoding: "utf8" });
  const [bin, temp, src] = ["bin", "temp", "src"].map((name) => join(dir, name));
  for (const path of [bin, temp, join(src, javaDir, "bin")]) mkdirSync(path, { recursive: true });
  writeFileSync(join(src, javaDir, "bin", "java"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const archive = join(dir, "other.tar.gz");
  execFileSync("tar", ["-czf", archive, "-C", src, javaDir]);
  // Called as: curl -fsSL -o <file> <url>
  writeFileSync(join(bin, "curl"), '#!/bin/sh\ncp "$OTHER_ARCHIVE" "$3"\n', { mode: 0o755 });
  const [envFile, pathFile] = ["env", "path"].map((name) => join(dir, name));
  writeFileSync(envFile, "");
  writeFileSync(pathFile, "");

  const result = spawnSync("bash", ["scripts/ci/install-java.sh"], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, OTHER_ARCHIVE: archive, RUNNER_TEMP: temp, GITHUB_ENV: envFile, GITHUB_PATH: pathFile },
  });

  expect(result.status).not.toBe(0);
  expect(result.stdout).toContain("FAILED");
  expect(readdirSync(temp)).not.toContain(javaDir);
  expect(readFileSync(envFile, "utf8")).toBe("");
  expect(readFileSync(pathFile, "utf8")).toBe("");
});
