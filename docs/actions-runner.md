# Actions dispatch runner

`createActionsDispatchRunner` (in `forge-core/sandbox`) runs a job in the repository's own GitHub Actions workflow instead of on your service: the repository's CI pays for the compute, and untrusted code runs on a fresh GitHub-hosted machine rather than next to your app's keys. Use it when the repository's own CI is the right place to run something, such as a reproduction command from an issue on the base and head commits of a PR.

```ts
import { createGitHubRest } from 'forge-core/github';
import { createActionsDispatchRunner } from 'forge-core/sandbox';

const runner = createActionsDispatchRunner({
  github: createGitHubRest({ http, token: installationToken }),
  repo: { owner: 'octo', repo: 'hello-world' },
  workflowFile: 'forge-sandbox.yml',
  ref: 'forge-sandbox', // a branch the maintainers control; see "Trust model"
});

const result = await runner.run({
  inputs: { sha: pull.head.sha, command: 'npm test -- test/parser.test.js' },
  timeoutMs: 20 * 60_000,
});
if (result.ok) console.log(result.value.conclusion, result.value.url);
```

## How a run is found

`workflow_dispatch` does not return the run it started. The runner sends a fresh `correlation_id` input with every dispatch, and the workflow puts it in the run's title with `run-name: sandbox ${{ inputs.correlation_id }}`. The runner then lists the workflow's `workflow_dispatch` runs created since a few minutes before the dispatch, takes the one titled exactly `sandbox <correlation id>` (runs of other ids, including concurrent dispatches, are ignored), and polls it until it completes. The result has the run's conclusion, its URL, the commit of `ref` the workflow came from, and every job of the latest attempt with its steps.

- **Timeouts.** If the run does not appear, or does not complete, within `timeoutMs` (30 minutes by default), the result is a `TIMEOUT` error whose message and `details` name the correlation id (and the run id and URL once the run was found). The run is not cancelled, so give the job its own `timeout-minutes`.
- **Rate limits.** A poll that is `RATE_LIMITED` does not end the run. The next wait doubles (up to `maxPollMs`, 2 minutes by default) and is at least the error's `retryAfterMs`; the next successful poll goes back to `pollMs` (10 seconds by default). A timeout whose last poll was rate limited says so in its message and in `details.lastError`, so it is not mistaken for a workflow that never started. The jobs of a completed run are read the same way, with at least `maxPollMs` allowed past `timeoutMs` so a finished run's outcome is not lost to one rate limit; if the read is still rate limited, the result is `RATE_LIMITED` with the run's `conclusion` in `details`.
- **Other errors** end the call with the stage (`dispatch`, `find`, `wait` or `jobs`) and the correlation id in `details`. After a dispatch that failed with `UPSTREAM` or `TIMEOUT` the run may still have started, so the id is there to look for it.

## Artifacts

Pass `collect: { maxFiles, maxBytes, maxArchiveBytes? }` to `run` to get back the files the workflow uploaded with `actions/upload-artifact`. After the run completes, the runner lists the run's artifacts and, for each one that has not expired, downloads its zip and reads it with `readZip`. The result gains `artifacts: { artifact, path, bytes }[]` (artifact by artifact, directory entries dropped) and an `artifactReport` (`listed`, `artifactsFound`, `totalBytes`, `skipped`, `limit`).

- **The token stays on GitHub.** GitHub answers the download with a redirect to a signed URL on another host. The REST client fetches that URL once, without the `authorization` header, only if it is `https`, and refuses a further redirect.
- **Caps.** `maxFiles` and `maxBytes` work as in the local and Docker runners' `collect`, summed over all artifacts. `maxFiles` can stop in the middle of an artifact; an artifact whose files would pass `maxBytes` is not returned and stops collection. `maxArchiveBytes` (64 MiB by default) caps each zip download, and an artifact GitHub lists as larger is not downloaded.
- **Problems never fail the run.** An expired artifact, a failed download, a zip `readZip` refuses (unsafe names, symlinks, bad CRC and so on) and a listing that fails are reported in `artifactReport`, and the run's conclusion and jobs are still returned.
- **Untrusted content.** The command under test can upload anything, so artifact names, paths and bytes are untrusted. Listing and downloading need `actions: read`.

## The workflow

Add this file to the default branch (GitHub only offers `workflow_dispatch` for workflows it finds there) and to the branch you dispatch on. Adapt the inputs to what your product sends; keep `correlation_id`, `run-name`, the permissions and the way inputs reach the shell.

```yaml
name: forge-sandbox
run-name: sandbox ${{ inputs.correlation_id }}

on:
  workflow_dispatch:
    inputs:
      correlation_id:
        description: Set by forge-core to find this run
        required: true
        type: string
      sha:
        description: Commit to check out and test
        required: true
        type: string
      command:
        description: Command to run with bash, passed as data
        required: true
        type: string

permissions:
  contents: read

jobs:
  run:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    env:
      SANDBOX_SHA: ${{ inputs.sha }}
      SANDBOX_COMMAND: ${{ inputs.command }}
    steps:
      - name: Check out the commit under test
        uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6.1.0
        with:
          ref: ${{ env.SANDBOX_SHA }}
          persist-credentials: false
      - name: Run the command
        run: bash -c "$SANDBOX_COMMAND"
```

Why it looks like this:

- **Inputs reach the shell through `env:` only.** GitHub replaces `${{ … }}` before the shell sees the script, so `run: ${{ inputs.command }}` or `run: git checkout ${{ inputs.sha }}` would let an input that contains quotes or `$(…)` rewrite the script. Here inputs become environment variables, and the script only reads `"$SANDBOX_COMMAND"`: the command still runs (that is the point), but nothing else in the script can be changed by it. `with:` reads `${{ env.SANDBOX_SHA }}` for the same reason. A test in forge-core checks this workflow never puts an `${{ … }}` expression in a `run:` script and only uses `inputs` in `run-name` and `env:`.
- **`permissions: contents: read`** gives the job's `GITHUB_TOKEN` read access to the repository and nothing else: no pushes, no comments, no package or release writes, no `id-token` for cloud logins.
- **No secrets.** The workflow references no `secrets.*`, and nothing else should be added to it. Secrets are only given to a job that names them.
- **`persist-credentials: false`** stops `actions/checkout` from leaving the token in `.git/config`, where the command could read it with a plain `git config` call.
- **The checkout action is pinned by commit**, so a moved tag cannot change what runs. Update the hash deliberately.
- **`timeout-minutes`** bounds the job on GitHub's side, since the runner's own timeout only stops waiting.

## Trust model

Treat the command and the checked-out commit as hostile. What they can and cannot reach:

- **They cannot change the workflow.** The workflow file comes from `ref`, not from the commit under test, so a PR cannot edit what runs around its code. Never dispatch on a branch the PR author can push to (such as a PR's head branch); pass the commit to test as an input.
- **They get a fresh GitHub-hosted machine** that is thrown away after the job. Nothing from your service is on it: your app's private key and installation tokens stay with the caller, which needs `actions: write` to dispatch and `actions: read` to poll.
- **They can read what the job can.** Assume the command can get the job's read-only `GITHUB_TOKEN` (hosted runners give it `sudo`, and the token is in the runner's memory), the checkout and the job's environment. On a public repository that is nothing new; on a private one it is the repository's contents, which the job has checked out anyway.
- **They have network access.** Unlike the Docker runner's `--network=none`, a hosted runner can reach the internet, so the command can download things or send out what it can read.
- **They can write the Actions cache of `ref`.** Caches written by a run can be restored by later runs on the same branch and by pull requests into it, and default-branch caches can be restored on every branch. Dispatch on a dedicated, protected branch (such as `forge-sandbox`) that carries the same workflow file rather than the default branch, and do not add `actions/cache` or setup steps that save caches to this workflow.
- **Outcomes are untrusted text.** Job and step names come from the workflow file and the run title from the inputs; escape them like any other text before putting them in a comment.
