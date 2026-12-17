// The image Claude Code tasks run in, on top of the sandbox's own image (release 12c design, "The box image"; plan, step
// 13). One Claude Code version is fixed here with the hashes of its packages, so a release always builds the same
// program. Docker is reached only through a DockerRun, as imageFor reaches it; `tachi sandbox build claude-code`
// (image.ts) builds it with buildImage.
import { createHash } from "node:crypto";
import { docker, type DockerRun } from "./docker.js";
import type { ImageInfo } from "./image.js";

// The fixed version and npm's integrity value of each package the image takes: the main package, and the native program's
// package for each kind of computer, by Docker's (and Debian's) name for it. Q1, answer 36: 2.1.345, the newest the
// user's 7-day npm wait allowed on 2026-12-18; each value read from npm's local cache and confirmed from the registry.
export interface ClaudeFixed {
  version: string;
  main: string;
  platforms: Record<string, { name: string; integrity: string }>;
}
export const CLAUDE_CODE: ClaudeFixed = {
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
};

export interface ClaudeImage { tag: string; text: Buffer; built: boolean }

// npm's integrity value as sha512sum reads it: hex, not base64.
const hexOf = (integrity: string): string => Buffer.from(integrity.slice("sha512-".length), "base64").toString("hex");

// The image's Dockerfile, given to the build on stdin. On top of `base`, as root: npm fetches the main package and this
// computer's native one without running any of their scripts (`npm pack` only downloads), each is checked against its
// fixed hash before it is unpacked, and the native program is linked as the release 12c checks linked it (Part B: the
// main package's own `claude` is a stub on such an install). The box's home is /tmp and its user can be any id
// (executor.ts, BOX_HOME), so /tmp/.claude, where the login file is mounted, is made writable by any user. The user is
// then put back to the sandbox image's own (sandbox/Dockerfile).
export function claudeImageText(base: string, fixed: ClaudeFixed = CLAUDE_CODE): Buffer {
  const v = fixed.version;
  const kinds = Object.entries(fixed.platforms).map(([arch, p]) => `      ${arch}) name=${p.name}; sum=${hexOf(p.integrity)};; \\`);
  const lines = [
    `FROM ${base}`,
    "USER root",
    "RUN set -eu; \\",
    '    case "$(dpkg --print-architecture)" in \\',
    ...kinds,
    "      *) exit 1;; \\",
    "    esac; \\",
    "    get=$(mktemp -d); \\",
    '    cd "$get"; \\',
    `    npm pack --ignore-scripts --cache "$get/cache" @anthropic-ai/claude-code@${v} "@anthropic-ai/$name@${v}"; \\`,
    `    echo "${hexOf(fixed.main)}  anthropic-ai-claude-code-${v}.tgz" | sha512sum --check --strict; \\`,
    `    echo "$sum  anthropic-ai-$name-${v}.tgz" | sha512sum --check --strict; \\`,
    "    to=/opt/claude-code/node_modules/@anthropic-ai; \\",
    '    mkdir -p "$to/claude-code" "$to/$name"; \\',
    `    tar -xzf anthropic-ai-claude-code-${v}.tgz -C "$to/claude-code" --strip-components=1; \\`,
    `    tar -xzf "anthropic-ai-$name-${v}.tgz" -C "$to/$name" --strip-components=1; \\`,
    '    chmod 755 "$to/$name/claude"; \\',
    '    ln -s "$to/$name/claude" /usr/local/bin/claude; \\',
    "    cd /; \\",
    '    rm -rf "$get"; \\',
    "    mkdir /tmp/.claude; \\",
    "    chmod 777 /tmp/.claude",
    "USER tachi",
  ];
  return Buffer.from(`${lines.join("\n")}\n`);
}

// The image on top of `base`, tagged by the first 12 hex of its text's SHA-256, so a new version, hash or base is a new
// image, and whether it is built. QB-1: a project's own sandbox image is refused ("project"), as its caller says, since
// that project's file decides what else is in the container the login or key goes into; Docker is not asked.
export async function claudeImageFor(
  base: Pick<ImageInfo, "tag" | "project">,
  run: DockerRun = docker,
  fixed: ClaudeFixed = CLAUDE_CODE,
): Promise<ClaudeImage | "project"> {
  if (base.project) return "project";
  const text = claudeImageText(base.tag, fixed);
  const tag = `tachikoma-claude-code:${createHash("sha256").update(text).digest("hex").slice(0, 12)}`;
  const got = await run(["image", "inspect", "--format", "{{.Id}}", tag]);
  return { tag, text, built: got !== "missing" && got.code === 0 };
}

// The base image's kind of computer, as Docker names it (amd64, arm64, ...): the one the build's `dpkg` will see. Undefined
// when Docker cannot say, or says nothing.
export async function claudeArchitecture(base: string, run: DockerRun = docker): Promise<string | undefined> {
  const got = await run(["image", "inspect", "--format", "{{.Architecture}}", base]);
  const architecture = got !== "missing" && got.code === 0 ? got.out.trim() : "";
  return architecture || undefined;
}
