import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CLAUDE_CODE, claudeArchitecture, claudeImageFor, claudeImageText } from "../../src/sandbox/claudeImage.js";
import type { DockerRun } from "../../src/sandbox/docker.js";

const BASE = "tachikoma-sandbox:0123456789ab";
// npm's integrity value as sha512sum writes it: hex, not base64.
const hexOf = (integrity: string) => Buffer.from(integrity.slice("sha512-".length), "base64").toString("hex");
const tagOf = (text: Buffer) => `tachikoma-claude-code:${createHash("sha256").update(text).digest("hex").slice(0, 12)}`;

// A stand-in for Docker: it records each call, says an image is built when it is in `built`, and answers the base
// image's architecture with `architecture`.
function fakeDocker(opts: { built?: string[]; architecture?: string; inspectCode?: number } = {}) {
  const calls: string[][] = [];
  const run: DockerRun = async (args) => {
    calls.push(args);
    if (args[0] === "image" && args[1] === "inspect" && args[3] === "{{.Architecture}}") {
      return { code: opts.inspectCode ?? 0, out: `${opts.architecture ?? "amd64"}\n`, err: "" };
    }
    if (args[0] === "image" && args[1] === "inspect") return { code: opts.built?.includes(args.at(-1)!) ? 0 : 1, out: "", err: "" };
    throw new Error(`unexpected docker ${args.join(" ")}`);
  };
  return { run, calls };
}

describe("the Claude Code image's text", () => {
  it("fixes Claude Code 2.1.345 and its packages' hashes, as read from the registry (answer 36)", () => {
    expect(CLAUDE_CODE).toEqual({
      version: "2.1.345",
      main: "sha512-mwifXFrbs/WOR1o1l8ID+yRf4WJX8NHnsJa9ptIXQ6fa0x3V2daTM+reUH+1TweENbxwLVa05UwdPDbCiiL3cg==",
      platforms: {
        amd64: {
          name: "claude-code-linux-x64",
          integrity: "sha512-HcfJXv9E7pq1c+vT5/geTkETr8zO+qcxBuRxbJy4qd+Foo+uNPPs+KUoyn31uby9xWJu9+Y8MrEQOD/AfnzeBg==",
        },
        arm64: {
          name: "claude-code-linux-arm64",
          integrity: "sha512-5mhdTtwepDcVBffxmR649nnhUNcaQIhTmE/yw2MTwPoXJMP62Fk5gqPdeeo1LlpQGdZ0L11qgmPvKtXQSKrX5g==",
        },
      },
    });
  });

  it("starts from the given base image and names the fixed version and each hash", () => {
    const text = claudeImageText(BASE).toString("utf8");
    expect(text.split("\n")[0]).toBe(`FROM ${BASE}`);
    expect(text).toContain("@anthropic-ai/claude-code@2.1.345");
    expect(text).toContain("@anthropic-ai/$name@2.1.345");
    expect(text).toContain(`${hexOf(CLAUDE_CODE.main)}  anthropic-ai-claude-code-2.1.345.tgz`);
    expect(text).toContain(`amd64) name=claude-code-linux-x64; sum=${hexOf(CLAUDE_CODE.platforms.amd64!.integrity)};;`);
    expect(text).toContain(`arm64) name=claude-code-linux-arm64; sum=${hexOf(CLAUDE_CODE.platforms.arm64!.integrity)};;`);
  });

  it("checks each package against its hash before anything from it is used, and runs no install scripts", () => {
    const text = claudeImageText(BASE).toString("utf8");
    const checks = [...text.matchAll(/sha512sum --check --strict/g)].map((m) => m.index);
    expect(checks).toHaveLength(2);
    const firstUse = text.indexOf("tar ");
    expect(firstUse).toBeGreaterThan(Math.max(...checks));
    expect(text).toContain("npm pack --ignore-scripts");
    expect(text).not.toMatch(/npm (install|ci|i|exec|run)\b|npx/);
  });

  it("links the native program directly, makes /tmp/.claude writable by any user, and leaves the base image's user", () => {
    const lines = claudeImageText(BASE).toString("utf8").trimEnd().split("\n");
    const text = lines.join("\n");
    expect(text).toContain('ln -s "$to/$name/claude" /usr/local/bin/claude');
    expect(text).toContain("mkdir /tmp/.claude");
    expect(text).toContain("chmod 777 /tmp/.claude");
    expect(lines.at(-1)).toBe("USER tachi");
  });

  it("gives a different tag for a changed version, hash or base, and the same tag for the same", () => {
    const tag = tagOf(claudeImageText(BASE));
    expect(tagOf(claudeImageText(BASE))).toBe(tag);
    expect(tagOf(claudeImageText("tachikoma-sandbox:ba9876543210"))).not.toBe(tag);
    expect(tagOf(claudeImageText(BASE, { ...CLAUDE_CODE, version: "2.1.346" }))).not.toBe(tag);
    expect(tagOf(claudeImageText(BASE, { ...CLAUDE_CODE, main: CLAUDE_CODE.platforms.arm64!.integrity }))).not.toBe(tag);
    const arm = { ...CLAUDE_CODE.platforms.arm64!, integrity: CLAUDE_CODE.main };
    expect(tagOf(claudeImageText(BASE, { ...CLAUDE_CODE, platforms: { ...CLAUDE_CODE.platforms, arm64: arm } }))).not.toBe(tag);
  });
});

describe("claudeImageFor", () => {
  it("answers the image's tag, text and whether it is built, through Docker", async () => {
    const text = claudeImageText(BASE);
    const tag = tagOf(text);
    const docker = fakeDocker();
    expect(await claudeImageFor({ tag: BASE, project: false }, docker.run)).toEqual({ tag, text, built: false });
    expect(docker.calls).toEqual([["image", "inspect", "--format", "{{.Id}}", tag]]);
    expect(await claudeImageFor({ tag: BASE, project: false }, fakeDocker({ built: [tag] }).run)).toEqual({ tag, text, built: true });
  });

  it("refuses a project's own sandbox image, told by its caller, without asking Docker (QB-1)", async () => {
    const docker = fakeDocker();
    expect(await claudeImageFor({ tag: `${BASE}-project`, project: true }, docker.run)).toBe("project");
    expect(docker.calls).toEqual([]);
  });
});

describe("claudeArchitecture", () => {
  it("reads the base image's architecture from Docker", async () => {
    const docker = fakeDocker({ architecture: "arm64" });
    expect(await claudeArchitecture(BASE, docker.run)).toBe("arm64");
    expect(docker.calls).toEqual([["image", "inspect", "--format", "{{.Architecture}}", BASE]]);
  });

  it("is undefined when Docker cannot say", async () => {
    expect(await claudeArchitecture(BASE, fakeDocker({ inspectCode: 1 }).run)).toBeUndefined();
  });

  it("is undefined when Docker's answer is empty", async () => {
    expect(await claudeArchitecture(BASE, fakeDocker({ architecture: " \t" }).run)).toBeUndefined();
  });
});
