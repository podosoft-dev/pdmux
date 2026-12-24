/**
 * The commands of the release template, written by the rules `checkout-scripts.ts` gives: a value is an argument and never part
 * of the text, POSIX `sh` on Linux and macOS, at most 4,000 characters each, and a dry run changes nothing.
 *
 * ⚠ THE COMMIT IS CHOSEN ONCE, BY `LOOK`. Every other script takes it as a value and none asks the remote for a newer one.
 *
 * Each environment has one folder, `<checkout>/.pdmux-worktrees/release-<workflow>-<environment>`, made anew by each deployment.
 * So a workflow leaves two folders at most, however often it fails, and what the test build left behind never reaches production.
 */
import { DEFAULT_BRANCH, OPEN_CHECKOUT, QUIET } from "./checkout-scripts";

/** Where the remote keeps the commit that was released last: no branch and no tag, so nothing that watches those starts from it. */
export const RELEASED_REF = "refs/pdmux/released";

/**
 * Finds the newest commit of the branch. Values: the checkout, the branch (empty: the remote's default one), the released ref,
 * the dry run. Answers the commit's hash alone, `NOTHING: <why>` or, in a dry run, `DRY: <what>`, and `NOT READY: <why>` with exit 69.
 * It fetches only where there is something new.
 */
export const LOOK = `${QUIET}
no() { echo "NOT READY: $*"; exit 69; }
${OPEN_CHECKOUT}
main=$2
if [ -z "$main" ]; then
${DEFAULT_BRANCH}
fi
seen=$(git ls-remote origin "refs/heads/$main" "$3" 2>/dev/null) || no "the remote of $1 did not answer, or refused this account"
new= old=
while read -r hash name; do
  case $name in "refs/heads/$main") new=$hash ;; "$3") old=$hash ;; esac
done <<EOF
$seen
EOF
[ -n "$new" ] || no "the remote of $1 has no branch $main"
[ "$new" = "$old" ] && { echo "NOTHING: the newest commit of $main, $new, is released already"; exit 0; }
[ "$4" = true ] && { echo "DRY: a run would release $new of $main"; exit 0; }
git fetch --quiet origin "+refs/heads/$main:refs/remotes/origin/$main" \${old:+"+$3:$3"} >/dev/null 2>&1 || no "$main could not be fetched in $1"
git cat-file -e "$new^{commit}" 2>/dev/null || no "$main was rewritten while pdmux looked at it"
if [ -z "$old" ]; then
  git update-ref -d "$3" 2>/dev/null
else
  git merge-base --is-ancestor "$old" "$new" 2>/dev/null || no "$main no longer holds the commit that was released last, $old. If that is meant, remove $3 from the remote; the next release then counts as the first"
fi
printf %s "$new"`;

/**
 * What the release brings, for the person who decides: a line per commit, thirty at most. Values: the checkout, the released
 * ref, the commit, and the sentence for a first release, which has nothing to be compared with.
 */
export const COMMITS = `${QUIET}
no() { echo "$*" >&2; exit 69; }
${OPEN_CHECKOUT}
range=$3
if git rev-parse --verify --quiet "$2^{commit}" >/dev/null; then range=$2..$3; else echo "$4"; fi
count=$(git rev-list --count "$range") || exit 69
git log --no-color --no-show-signature -n 30 --format='%h %<(100,trunc)%s' "$range" | sed 's/ *$//'
[ "$count" -le 30 ] || echo "... +$((count - 30))"`;

/**
 * Runs one of the person's four commands on the commit. Values: the checkout, the commit, `test` or `production`, the
 * workflow's id, `deploy` or `check`, the command, the dry run. A deployment gets a new folder, a check the folder of its
 * deployment. The step ends as the command does; what kept the command from starting is `NOT STARTED: <why>` with exit 69, and
 * `MOVED: <why>` with it where the deployment left its folder at another commit: a check there would speak of that one.
 */
export const RUN = `${QUIET}
[ "$7" = true ] && { echo "DRY: the command to $5 $3 was not run"; exit 0; }
no() { echo "NOT STARTED: $*"; exit 69; }
case $2 in ''|*[!0-9a-f]*) no "no commit was chosen" ;; esac
case $4 in ''|*[!0-9A-Za-z-]*) no "the workflow has no id" ;; esac
${OPEN_CHECKOUT}
base=$root/.pdmux-worktrees
at=$base/release-$4-$3
if [ "$5" = deploy ]; then
  [ -L "$base" ] && no "$base is a link"
  mkdir -p "$base" 2>/dev/null && printf '*\\n' > "$base/.gitignore" || no "this account cannot write in $root"
  git worktree remove --force "$at" >/dev/null 2>&1
  [ -e "$at" ] && no "$at of an earlier release could not be removed"
  git worktree add --quiet --detach "$at" "$2" >/dev/null 2>&1 || no "git could not make the folder $at"
fi
[ -e "$at/.git" ] && cd "$at" || no "there is no folder $at"
now=$(git rev-parse HEAD) || no "$at could not be read"
[ "$now" = "$2" ] || { echo "MOVED: the deployment left $at at the commit $now"; exit 69; }
export PDMUX_RELEASE_COMMIT="$2"
exec sh -c "$6" < /dev/null`;

/**
 * Keeps the commit as the released one. Values: the checkout, the released ref, the commit, the dry run. Asked twice it answers
 * the same. Without a force, so the remote refuses to go back to an older commit; without the checkout's own push hook, which
 * is for work that is pushed.
 */
export const RECORD = `${QUIET}
[ "$4" = true ] && { echo "DRY: no commit was recorded"; exit 0; }
no() { echo "NOT RECORDED: $*"; exit 69; }
case $3 in ''|*[!0-9a-f]*) no "no commit was chosen" ;; esac
${OPEN_CHECKOUT}
git push --quiet --no-verify origin "$3:$2" >/dev/null 2>&1
seen=$(git ls-remote origin "$2" 2>/dev/null) || no "the remote did not answer"
case $seen in "$3"*) echo "RECORDED $3" ;; *) no "the remote did not take $2" ;; esac`;

/** Removes the two folders after a release that went well. Values: the checkout, the workflow's id, the dry run. */
export const TIDY = `${QUIET}
[ "$3" = true ] && exit 0
no() { echo "KEPT: $*"; exit 69; }
case $2 in ''|*[!0-9A-Za-z-]*) no "the workflow has no id" ;; esac
${OPEN_CHECKOUT}
for one in test production; do git worktree remove --force "$root/.pdmux-worktrees/release-$2-$one" >/dev/null 2>&1; done
exit 0`;
