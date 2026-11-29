import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { type DockerRun, dockerState, HostFileError, launch, lineSplitter } from "../../src/sandbox/docker.js";
import { tempDir } from "../helpers.js";

// A stand-in for Docker (release 7 plan, choice 69): it records each call's arguments and gives a set answer. No file is
// written or run, and PATH is not changed.
function fakeDocker(answer: Awaited<ReturnType<DockerRun>>) {
  const calls: string[][] = [];
  const run: DockerRun = async (args) => {
    calls.push(args);
    return answer;
  };
  return { run, calls };
}

describe("dockerState", () => {
  it("asks for the server's OS, and is ready when it is Linux", async () => {
    const docker = fakeDocker({ code: 0, out: "linux\n", err: "" });
    expect(await dockerState(docker.run)).toBe("ready");
    expect(docker.calls).toEqual([["version", "--format", "{{.Server.Os}}"]]);
  });

  it("is windows when Docker is set to Windows containers (choice 78)", async () => {
    expect(await dockerState(fakeDocker({ code: 0, out: "windows\n", err: "" }).run)).toBe("windows");
  });

  it("is denied when this user is not allowed to use Docker (choice 78)", async () => {
    const err = "permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock: connect: Permission Denied\n";
    expect(await dockerState(fakeDocker({ code: 1, out: "\n", err }).run)).toBe("denied");
  });

  it("is missing when no docker program is found", async () => {
    expect(await dockerState(fakeDocker("missing").run)).toBe("missing");
  });

  it("is stopped when the client cannot reach the server", async () => {
    const err = "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?\n";
    const docker = fakeDocker({ code: 1, out: "\n", err });
    expect(await dockerState(docker.run)).toBe("stopped");
  });
});

// Release 9 plan, step 10 (Q1 (a)): the part of `docker` that starts a program and wires its pipes, given Node's own
// program in Docker's place, so a host file's raw bytes go to the program and its raw output to a host file.
describe("launch, the runner's raw-byte route", () => {
  // A program that copies its input to its output.
  const echo = ["-e", "process.stdin.pipe(process.stdout)"];

  it("passes a file with every byte value, larger than one stream chunk, to the program and back unchanged", async () => {
    // More than one stream chunk, by Node's own chunk size.
    const probe = createReadStream(import.meta.filename);
    const chunk = probe.readableHighWaterMark;
    probe.destroy();
    const dir = tempDir("tachi-raw-");
    const bytes = Buffer.from(Array.from({ length: chunk * 2 + 1 }, (_, i) => i % 256));
    await writeFile(path.join(dir, "in.bin"), bytes);
    const got = await launch(process.execPath, echo, { from: path.join(dir, "in.bin"), to: path.join(dir, "out.bin") });
    expect(got).toEqual({ code: 0, out: "", err: "", sha256: createHash("sha256").update(bytes).digest("hex") });
    expect(await readFile(path.join(dir, "out.bin"))).toEqual(bytes);
  });

  it("rejects with the host-file kind of error when the output file's folder is missing, and when the input cannot be read", async () => {
    const dir = tempDir("tachi-raw-");
    await writeFile(path.join(dir, "in.bin"), "x");
    const noFolder = launch(process.execPath, echo, { from: path.join(dir, "in.bin"), to: path.join(dir, "missing", "out.bin") });
    await expect(noFolder).rejects.toBeInstanceOf(HostFileError);
    await expect(noFolder).rejects.toMatchObject({ error: { code: "ENOENT" } });
    const noInput = launch(process.execPath, echo, { from: path.join(dir, "none.bin"), to: path.join(dir, "out.bin") });
    await expect(noInput).rejects.toBeInstanceOf(HostFileError);
    expect(existsSync(path.join(dir, "out.bin"))).toBe(false);
  });
});

describe("lineSplitter", () => {
  it("gives each whole line as it comes, then what is left at the end", () => {
    const lines: string[] = [];
    const split = lineSplitter((line) => lines.push(line));
    split.add("#1 [internal] load");
    split.add(" build definition\r\n#2 done\n\n#3 ");
    expect(lines).toEqual(["#1 [internal] load build definition", "#2 done", ""]);
    split.add("last");
    split.end();
    expect(lines).toEqual(["#1 [internal] load build definition", "#2 done", "", "#3 last"]);
  });

  it("gives nothing at the end when the output ended with a new line", () => {
    const lines: string[] = [];
    const split = lineSplitter((line) => lines.push(line));
    split.add("one\n");
    split.end();
    expect(lines).toEqual(["one"]);
  });
});
