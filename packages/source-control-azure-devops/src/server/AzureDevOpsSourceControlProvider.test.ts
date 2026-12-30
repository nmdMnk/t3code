import * as NodeServices from "@effect/platform-node/NodeServices";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import { processOutput } from "@t3tools/source-control-testing/TestSourceControlHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import { assert, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";
import * as AzureDevOpsSourceControlProvider from "./AzureDevOpsSourceControlProvider.ts";
import { AzureCliInstallLocation } from "./azureCliLauncher.ts";
import { PAT_ACCOUNT_SCRIPT } from "./azureDevOpsPatAccount.ts";

const { parseAuth } = AzureDevOpsSourceControlProvider.discovery;

it("reads the signed-in Azure account and says when az is signed out", () => {
  assert.deepStrictEqual(parseAuth(processOutput("azure-user@example.com\n")), {
    status: "authenticated",
    account: Option.some("azure-user@example.com"),
    host: Option.some("dev.azure.com"),
    detail: Option.none(),
  });
  assert.strictEqual(
    parseAuth(
      processOutput("", {
        stderr: "Please run 'az login' to setup account.\n",
        exitCode: ChildProcessSpawner.ExitCode(1),
      }),
    ).status,
    "unauthenticated",
  );
  assert.strictEqual(parseAuth(processOutput("\n")).status, "unknown");
});

it.effect("finds an `az devops login` when az itself is signed out", () => {
  const signedOut = processOutput("", {
    stderr: "Please run 'az login' to setup account.\n",
    exitCode: ChildProcessSpawner.ExitCode(1),
  });
  let account = signedOut;
  let pat = "";
  const organizations: Array<string | undefined> = [];
  const run: SourceControlHost.SourceControlHost["Service"]["process"]["run"] = (input) => {
    if (input.command === "git") {
      const url = "https://acme.visualstudio.com/platform/_git/web";
      return Effect.succeed(processOutput(`origin\t${url} (fetch)\norigin\t${url} (push)\n`));
    }
    if (input.args.includes(PAT_ACCOUNT_SCRIPT)) {
      organizations.push(input.args.at(-1));
      return Effect.succeed(processOutput(`a warning\r\n${pat}\r\n`));
    }
    return Effect.succeed(
      input.args.includes("account") ? account : processOutput("azure-cli: 2.86.0\n"),
    );
  };
  const windows = Layer.mergeAll(
    TestSourceControlHost.layer({ process: { run } }),
    Layer.succeed(HostProcess.Platform, "win32"),
    Layer.succeed(HostProcess.Environment, { PATH: "C:\\tools" }),
    Layer.succeed(SpawnExecutableResolution, async () => "C:\\CLI2\\wbin\\az.cmd"),
    Layer.succeed(AzureCliInstallLocation, () => ({
      interpreter: "C:\\CLI2\\python.exe",
      installer: "MSI" as const,
    })),
  );
  return Effect.gen(function* () {
    const { probe } = yield* AzureDevOpsSourceControlProvider.makeDiscovery;
    for (const [answer, status, name] of [
      ['{"status":"signed-in","account":"pat@acme.dev"}', "authenticated", "pat@acme.dev"],
      ['{"status":"signed-out"}', "unauthenticated", undefined],
      ['{"status":"rejected"}', "unauthenticated", undefined],
      ['{"status":"extension-missing"}', "unauthenticated", undefined],
      ['{"status":"organization-unknown"}', "unknown", undefined],
      ['{"status":"unverified"}', "unknown", undefined],
      ["Traceback (most recent call last):", "unknown", undefined],
    ] as const) {
      pat = answer;
      const { auth } = yield* probe("/repo");
      assert.strictEqual(auth.status, status, answer);
      assert.strictEqual(Option.getOrUndefined(auth.account), name, answer);
    }
    assert.deepStrictEqual([...new Set(organizations)], ["https://acme.visualstudio.com"]);

    // A working `az login` wins, without asking the extension.
    const asked = organizations.length;
    account = processOutput("aad@acme.dev\n");
    const { auth } = yield* probe("/repo");
    assert.deepStrictEqual(auth.account, Option.some("aad@acme.dev"));
    assert.strictEqual(organizations.length, asked);
  }).pipe(Effect.provide(AzureDevOpsCli.layer.pipe(Layer.provideMerge(windows))));
});

it.effect("names the remote's repository when reading the default branch", () => {
  const run = vi.fn<SourceControlHost.SourceControlHost["Service"]["process"]["run"]>(() =>
    Effect.succeed(
      processOutput(
        JSON.stringify({
          name: "My Repo",
          webUrl: "https://dev.azure.com/acme/project/_git/My%20Repo",
          remoteUrl: "https://dev.azure.com/acme/project/_git/My%20Repo",
          sshUrl: "git@ssh.dev.azure.com:v3/acme/project/My%20Repo",
          defaultBranch: "refs/heads/master",
        }),
      ),
    ),
  );
  const support = Layer.mergeAll(
    TestSourceControlHost.layer({ process: { run } }),
    NodeServices.layer,
  );
  return Effect.gen(function* () {
    const provider = yield* AzureDevOpsSourceControlProvider.make;
    for (const [remoteUrl, repository, scoped] of [
      ["https://acme@dev.azure.com/acme/project/_git/My%20Repo", "My Repo", true],
      ["https://dev.azure.com/acme/project/_git/My%20Repo?view=x#readme", "My Repo", false],
      ["https://acme.visualstudio.com/DefaultCollection/project/_git/My%20Repo/", "My Repo", false],
      ["git@ssh.dev.azure.com:v3/acme/project/My%20Repo", "My Repo", true],
      ["ssh://git@ssh.dev.azure.com/v3/acme/project/My%20Repo", "My Repo", true],
      ["https://dev.azure.com/acme/project/_git/service.git", "service.git", true],
      ["https://dev.azure.com/acme/project/_git/-repo", "-repo", true],
      ["https://dev.azure.com/acme/project/_git/%40.env", null, false],
    ] as const) {
      run.mockClear();
      const branch = yield* provider.getDefaultBranch({
        cwd: "/repo",
        context: {
          provider: {
            kind: SourceControlProviderKind.make("azure-devops"),
            name: "Azure DevOps",
            baseUrl: "https://dev.azure.com",
          },
          remoteName: "origin",
          remoteUrl,
        },
      });
      if (repository === null) {
        assert.strictEqual(branch, null, remoteUrl);
        assert.strictEqual(run.mock.calls.length, 0, remoteUrl);
        continue;
      }
      assert.strictEqual(branch, "master", remoteUrl);
      const args = [...(run.mock.calls.find(([input]) => input.command !== "git")?.[0].args ?? [])];
      assert.include(args, `--repository=${repository}`, remoteUrl);
      // The selected remote names the project, not the checkout's primary remote.
      if (scoped) assert.include(args, "--project=project", remoteUrl);
    }
  }).pipe(Effect.provide(AzureDevOpsCli.layer.pipe(Layer.provideMerge(support))));
});

it.effect.each([
  [
    "creates a missing branch from the fetched head",
    [],
    ["fetchRemoteBranch:upstream/feature/x->feature/x"],
  ],
  ["fetches without resetting an existing branch", ["feature/x"], ["fetchRemoteTrackingBranch"]],
] as const)("checks a pull request out with git and %s", ([, localBranches, fetches]) => {
  const calls: Array<string> = [];
  return Effect.gen(function* () {
    const provider = yield* AzureDevOpsSourceControlProvider.make;
    yield* provider.checkoutChangeRequest({
      cwd: "/repo",
      reference: "42",
      context: {
        provider: {
          kind: SourceControlProviderKind.make("azure-devops"),
          name: "Azure DevOps",
          baseUrl: "https://dev.azure.com",
        },
        remoteName: "upstream",
        remoteUrl: "https://dev.azure.com/acme/project/_git/repo",
      },
    });
    assert.deepStrictEqual(calls, [...fetches, "switchRef:feature/x"]);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(AzureDevOpsCli.AzureDevOpsCli)({
          getPullRequest: () =>
            Effect.succeed({
              number: 42,
              title: "Change",
              url: "https://dev.azure.com/acme/project/_git/repo/pullrequest/42",
              baseRefName: "main",
              headRefName: "feature/x",
              state: "open",
              isCrossRepository: false,
              closedAt: null,
              mergedAt: null,
              updatedAt: Option.none(),
            }),
        }),
        TestSourceControlHost.layer({
          git: {
            listLocalBranchNames: () => Effect.succeed([...localBranches]),
            fetchRemoteBranch: (input) => {
              calls.push(
                `fetchRemoteBranch:${input.remoteName}/${input.remoteBranch}->${input.localBranch}`,
              );
              return Effect.void;
            },
            fetchRemoteTrackingBranch: () => {
              calls.push("fetchRemoteTrackingBranch");
              return Effect.void;
            },
            switchRef: (input) => {
              calls.push(`switchRef:${input.refName}`);
              return Effect.succeed({ refName: input.refName });
            },
          },
        }),
      ),
    ),
  );
});
