/**
 * The commands a gallery template runs in a repository on a host, each a whole POSIX `sh` script inside the definition:
 * nothing has to be installed for them but git and, for a pull request, `gh`.
 *
 * - They run as `sh -c <script> <name> <values…>`. ⚠ A VALUE IS AN ARGUMENT, NEVER PART OF THE SCRIPT'S TEXT.
 * - The first line of the output starts with one of the script's own words, which the step's outcomes match. An answer that
 *   no word fits is for a person: a template draws a line for it.
 * - Linux and macOS both: no `timeout`, no `flock`, no `readlink -f`, no `date` arithmetic.
 * - ⚠ A DRY RUN RUNS A COMMAND FOR REAL (WORKFLOWS.md §5.6), so each script takes `{{ run.dryRun }}` and then changes nothing.
 * - A saved argument holds at most 4,000 characters.
 *
 * The work happens in a git worktree of its own, `<checkout>/.pdmux-worktrees/<number>-<run>`: below the checkout, so a coding
 * CLI that was told to trust the checkout asks nothing there. `.pdmux-worktrees` ignores itself, and so does `.pdmux-run`
 * inside each worktree, which holds the issue, the plan and what the last check said: a CLI and a judge that work in the
 * worktree find everything in the one folder they may read. The person's branch, index and files are never touched.
 */

/** What every script starts with: git never asks for a name, and no variable of the caller's points it at another repository. */
export const QUIET = `export GIT_TERMINAL_PROMPT=0
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE`;

/** Goes to the checkout at the first value, `root` from then on. `no` is the script's own way to say why it cannot. */
export const OPEN_CHECKOUT = `case $1 in "~") root=$HOME ;; "~/"*) root=$HOME/\${1#"~/"} ;; *) root=$1 ;; esac
cd "$root" 2>/dev/null || no "there is no folder $1 on this host"
root=$(git rev-parse --show-toplevel 2>/dev/null) && cd "$root" || no "$1 is not a git checkout"
url=$(git remote get-url origin 2>/dev/null) || no "$1 has no remote named origin"`;

/** The remote's default branch, as `main`. */
export const DEFAULT_BRANCH = `head=$(git ls-remote --symref origin HEAD 2>/dev/null) || no "the remote of $1 did not answer, or refused this account"
case $head in "ref: refs/heads/"*) ;; *) no "the remote of $1 names no default branch" ;; esac
main=\${head#"ref: refs/heads/"}
main=\${main%%[[:space:]]*}`;

/**
 * Makes the worktree on a new branch from the remote's default branch.
 * Values: the checkout, `owner/repo`, the issue's number (or a key such as `OPS-12`), the run's id, the folder of the saved issue (from the home), the dry
 * run, the GitHub host. Answers `READY <folder>`, `NOT READY <why>` or `DRY`.
 */
export const PLACE = `${QUIET}
no() { echo "NOT READY: $*"; exit 0; }
number=$3 run=$4 issue=$HOME/$5
case $number in ''|[.-]*|*[!0-9A-Za-z._-]*) no "the issue has no number" ;; esac
case $run in ''|*[!0-9A-Za-z-]*) no "the run has no id" ;; esac
${OPEN_CHECKOUT}
url=\${url%/}
have=$(printf %s "\${url%.git}" | tr '[:upper:]' '[:lower:]')
want=$(printf %s "$2" | tr '[:upper:]' '[:lower:]')
case $have in *"/$want"|*":$want") ;; *) no "$1 is a checkout of another repository than $2" ;; esac
${DEFAULT_BRANCH}
git var GIT_AUTHOR_IDENT >/dev/null 2>&1 || no "git has no name and e-mail to commit with in $1"
command -v gh >/dev/null 2>&1 || no "the GitHub command line tool (gh) is not installed"
gh auth status --hostname "$7" >/dev/null 2>&1 || no "gh is not logged in to $7"
[ "$6" = true ] && { echo "DRY: a run would make a worktree of $main in $root"; exit 0; }
[ -f "$issue/issue.md" ] || no "the saved issue is not in ~/$5"
base=$root/.pdmux-worktrees
at=$base/$number-$run
[ -f "$at/.pdmux-run/ready" ] && { echo "READY $at"; exit 0; }
[ -L "$base" ] && no "$base is a link"
undo() {
  git worktree remove --force "$at" >/dev/null 2>&1
  git branch -D "$branch" >/dev/null 2>&1
  no "$@"
}
[ -e "$at" ] && no "$at was left half made; remove it with git worktree remove"
git fetch --quiet origin "+refs/heads/$main:refs/remotes/origin/$main" >/dev/null 2>&1 || no "$main could not be fetched in $1"
start=$(git rev-parse --verify --quiet "refs/remotes/origin/$main^{commit}") || no "$main could not be read in $1"
mkdir -p "$base" 2>/dev/null && printf '*\\n' > "$base/.gitignore" || no "this account cannot write in $root"
n=1 branch=pdmux/$number
while :; do
  if ! git show-ref --verify --quiet "refs/heads/$branch"; then
    git ls-remote --exit-code origin "refs/heads/$branch" >/dev/null 2>&1
    [ $? = 2 ] && break
  fi
  n=$((n + 1))
  [ "$n" -gt 20 ] && no "every branch name for issue $number is taken: remove old pdmux/$number branches"
  branch=pdmux/$number-$n
done
git worktree add --quiet --no-track -b "$branch" "$at" "$start" >/dev/null 2>&1 || undo "git could not make a worktree in $base"
[ -e "$at/.pdmux-run" ] && undo "$2 has a folder named .pdmux-run of its own"
mkdir "$at/.pdmux-run" && printf '*\\n' > "$at/.pdmux-run/.gitignore" && cp -R "$issue" "$at/.pdmux-run/issue" || undo "the issue could not be copied to $at"
own=$(git -C "$at" rev-parse --absolute-git-dir) && printf '%s\\n%s\\n' "$start" "$branch" > "$own/pdmux-base" && : > "$at/.pdmux-run/ready" || undo "$at could not be written"
echo "READY $at"`;

/** The folder alone, out of the answer of `PLACE` and without the line's end, which `$(…)` drops: later steps start in it and read it from this step, also in a continued run. */
export const PLACE_FOLDER = `at=$(printf %s "\${1#"READY "}")
case $at in /*/.pdmux-worktrees/*) printf %s "$at" ;; *) exit 69 ;; esac`;

/** Reads what `PLACE` noted beside the worktree's own git files, where no CLI working in it writes: `base` and `branch`. */
const NOTED = `own=$(git rev-parse --absolute-git-dir 2>/dev/null) || exit 69
{ read -r base && read -r branch; } < "$own/pdmux-base" || exit 69`;

/** Nothing uncommitted and nothing new, whatever the checkout's own `status.showUntrackedFiles` hides. */
const CLEAN = `clean() { [ -z "$(git status --porcelain --untracked-files=normal)" ]; }`;

/**
 * Whether the work is done, measured and not asked: commits of its own, nothing uncommitted, nothing published, and the
 * person's test command passes on that very commit. Values: the worktree, the test command, the dry run.
 * Answers `PASS <commit>` or `MISSING: <why>`, which it also leaves in `.pdmux-run/check.txt` for the session. What the tests
 * printed stays in `.pdmux-run/tests.log`: it can hold a secret, so it goes into no answer.
 * ⚠ THE TESTS RUN IN A CHECKOUT OF THE COMMIT ALONE, `<worktree>-test`, made for them and removed after them: in the session's
 * own folder a file git ignores, such as a `.env` the CLI wrote, could make a commit pass that fails everywhere else.
 */
export const CHECK_WORK = `${QUIET}
[ "$3" = true ] && { echo "MISSING: this is a dry run, so nothing was tested"; exit 0; }
cd "$1" 2>/dev/null || exit 69
${NOTED}
missing() {
  echo "MISSING: $*" > .pdmux-run/check.txt
  echo "MISSING: $*"
  exit 0
}
${CLEAN}
[ "$(git symbolic-ref --quiet --short HEAD)" = "$branch" ] || missing "the work is not on the branch $branch"
commit=$(git rev-parse HEAD) || exit 69
git merge-base --is-ancestor "$base" "$commit" || missing "the branch no longer starts from the commit it was made from"
[ "$(git rev-list --count "$base..$commit")" -gt 0 ] || missing "there is no commit on the branch yet"
clean || missing "there are changes that are not committed"
git ls-remote --exit-code origin "refs/heads/$branch" >/dev/null 2>&1
case $? in
  0) missing "the branch $branch is on the remote already, and nothing may be published before the review" ;;
  2) ;;
  *) echo "the remote did not answer" >&2; exit 69 ;;
esac
alone=$1-test
git worktree remove --force "$alone" >/dev/null 2>&1
git worktree add --quiet --detach "$alone" "$commit" >/dev/null 2>&1 || { echo "git could not make the folder $alone to test in" >&2; exit 69; }
(cd "$alone" && exec sh -c "$2") > .pdmux-run/tests.log 2>&1 < /dev/null
code=$?
git worktree remove --force "$alone" >/dev/null 2>&1
[ "$code" = 0 ] || missing "the test command ended with exit code $code; what it printed is in .pdmux-run/tests.log. It ran in a new folder that holds the commit and nothing git ignores"
[ "$(git rev-parse HEAD)" = "$commit" ] && clean || missing "the work was changed while the tests ran"
git diff --no-color --no-ext-diff "$base" "$commit" > .pdmux-run/change.diff || exit 69
rm -f .pdmux-run/check.txt
echo "PASS $commit"`;

/**
 * One line about a pull request: state, draft, head commit, base branch, checks, checks under way, checks that did not pass,
 * checks that succeeded, seconds since a check last began or ended (or it was opened), and since it was opened.
 */
const PULL_REQUEST = `[.statusCheckRollup // [] | .[] | if .__typename == "StatusContext" then .state elif .status != "COMPLETED" then "PENDING" else .conclusion end] as $c
| ([.createdAt, ((.statusCheckRollup // [])[] | .startedAt, .completedAt)] | map(select(. != null and . != "")) | max) as $last
| [.state, .isDraft, .headRefOid, .baseRefName, ($c | length), ($c | map(select(. == "PENDING" or . == "EXPECTED")) | length),
  ($c | map(select(. != "PENDING" and . != "EXPECTED" and . != "SUCCESS" and . != "NEUTRAL" and . != "SKIPPED")) | length),
  ($c | map(select(. == "SUCCESS")) | length), (now - ($last | fromdateiso8601) | floor),
  (now - (.createdAt | fromdateiso8601) | floor)] | map(tostring) | join(" ")`;

/**
 * Reads the pull request and stops unless it holds the reviewed commit and goes into the default branch: whoever opened it
 * was a CLI that was asked to. Values: its address, the answer of `CHECK_WORK`, `host/owner/repo`, the dry run.
 */
const REVIEWED = `refused() { echo "REFUSED: $*"; exit 0; }
waiting() { echo "WAITING: $*"; exit 75; }
[ "$4" = true ] && refused "this is a dry run, so nothing was looked at or merged"
export GH_PROMPT_DISABLED=1
commit=\${2#"PASS "}
commit=\${commit%%[!0-9a-f]*}
[ \${#commit} -ge 40 ] || refused "no reviewed commit is known"
look() { gh pr view "$1" --json state,isDraft,headRefOid,baseRefName,createdAt,statusCheckRollup --jq '${PULL_REQUEST}' 2>/dev/null; }
seen=$(look "$1")
read -r state draft head base checks pending failed passed quiet age <<EOF
$seen
EOF
[ -n "$age" ] || waiting "GitHub did not answer"
read -r main how <<EOF
$(gh repo view "$3" --json defaultBranchRef,mergeCommitAllowed,squashMergeAllowed --jq '.defaultBranchRef.name + (if .mergeCommitAllowed then " --merge" elif .squashMergeAllowed then " --squash" else " --rebase" end)' 2>/dev/null)
EOF
[ -n "$how" ] || waiting "GitHub did not answer"
[ "$head" = "$commit" ] || refused "the pull request holds another commit than the reviewed one"
[ "$base" = "$main" ] || refused "the pull request goes into $base and not into $main"
[ "$state" = CLOSED ] && refused "the pull request was closed"`;

/**
 * Whether the pull request is what was reviewed, for a person who merges it. Values as `REVIEWED`. Answers `AS REVIEWED`,
 * `REFUSED: <why>`, or `WAITING: <what for>` with exit 75, which the step's `retry.pending` asks again about.
 */
export const VERIFY = `${REVIEWED}
echo "AS REVIEWED"`;

/**
 * Merges the reviewed commit once the repository's checks passed. Values as `REVIEWED`. Answers `MERGED`, `REFUSED: <why>`,
 * or `WAITING: <what for>` with exit 75, which the step's `retry.pending` asks again about.
 * ⚠ WITHOUT A CHECK THAT SUCCEEDED IT IS REFUSED, NOT MERGED (skipped ones say nothing): nothing but this host has then tested
 * the change. GitHub does not say which checks are still to come, so it also waits until none began or ended for three minutes.
 */
export const MERGE = `${REVIEWED}
[ "$state" = MERGED ] && { echo "MERGED"; exit 0; }
[ "$draft" = false ] || refused "the pull request is a draft"
[ "$failed" = 0 ] || refused "$failed of $checks checks did not pass"
[ "$pending" = 0 ] || waiting "$pending of $checks checks are still running"
[ "$quiet" -ge 180 ] || waiting "checks may still be starting"
if [ "$passed" = 0 ]; then
  [ "$age" -ge 600 ] || waiting "no check has succeeded yet"
  refused "none of its $checks checks succeeded, so nothing but this host tested the change"
fi
said=$(gh pr merge "$1" "$how" --match-head-commit "$commit" 2>&1)
code=$?
case $(look "$1") in "MERGED "*) echo "MERGED"; exit 0 ;; esac
[ "$code" = 0 ] || refused "GitHub did not merge it: $(printf %s "$said" | head -n 1 | cut -c1-160)"
waiting "GitHub has not finished the merge"`;

/**
 * Removes a worktree of `PLACE`. Values: the worktree, why, the dry run. Answers `REMOVED` or `KEPT <folder>: <why>`.
 * - `published`, after a run that ended well: nothing uncommitted, and the last commit of the branch and the one that is checked
 *   out are each on the remote (a branch, or the pull request's own ref) or are the one it started from.
 * - `unused` and `failed`: nothing of the run is in it at all, not even a plan or a file git ignores.
 * - Any other word, which is how a run ended that a person has to look at: never. They, or the CLI, may be in it.
 */
export const CLEAR = `${QUIET}
kept() { echo "KEPT $at: $*"; exit 0; }
at=$1
[ "$3" = true ] && kept "this is a dry run"
case $at in /*/.pdmux-worktrees/*) ;; *) kept "this is not a folder pdmux made" ;; esac
cd "$at" 2>/dev/null || { echo "REMOVED"; exit 0; }
${NOTED}
git worktree remove --force "$at-test" >/dev/null 2>&1
case $2 in published|unused|failed) ;; *) kept "somebody may go on in it" ;; esac
${CLEAN}
clean || kept "it holds changes that are not committed"
tip=$(git rev-parse --verify --quiet "refs/heads/$branch") || kept "its branch $branch is gone"
for commit in "$(git rev-parse HEAD)" "$tip"; do
  [ "$commit" = "$base" ] && continue
  git ls-remote origin 2>/dev/null | grep "^$commit" >/dev/null || kept "it holds commits that are not on the remote"
done
if [ "$2" != published ]; then
  [ "$(git reflog show --format=%H HEAD | sort -u)" = "$base" ] && [ "$tip" = "$base" ] || kept "there were commits in it"
  [ "$(cd .pdmux-run && LC_ALL=C ls -A | tr '\\n' ' ')" = ".gitignore issue ready " ] &&
    [ "$(git status --porcelain --ignored --untracked-files=normal)" = "!! .pdmux-run/" ] || kept "it holds what the run wrote"
fi
common=$(cd "$(git rev-parse --git-common-dir)" && pwd) && cd "$common" || exit 69
git --git-dir="$common" worktree remove "$at" >/dev/null 2>&1 || kept "git did not remove it"
git --git-dir="$common" branch -D "$branch" >/dev/null 2>&1
echo "REMOVED"`;
