// Package notes finds the previous release of a package and the changes since it.
package notes // cspell:ignore oneline

import (
	"context"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"

	ci "github.com/megalomania428/go-lib-ci"
	"github.com/megalomania428/harness/golang/internal/manifest"
	"golang.org/x/mod/semver"
)

// history is all that the notes take from git. It is read before the model starts: the
// model can write to the repository, so git must not run there on the host afterwards.
// The first release has only the head.
type history struct {
	tag, base, head string
	log, diff       string
}

// readHistory compares HEAD, the commit of the pushed tag, with the previous release.
func readHistory(ctx context.Context, root string, p manifest.Package) (history, error) {
	var h history
	shallow, err := git(ctx, root, "rev-parse", "--is-shallow-repository")
	if err != nil {
		return h, err
	}
	if shallow != "false" {
		return h, errors.New("a shallow clone hides the previous release")
	}
	if h.head, err = git(ctx, root, "rev-parse", "--verify", "HEAD^{commit}"); err != nil {
		return h, err
	}
	if h.tag, err = previousTag(ctx, root, p); err != nil || h.tag == "" {
		return h, err
	}
	h.base, err = git(ctx, root, "rev-parse", "--verify", "refs/tags/"+h.tag+"^{commit}")
	if err != nil {
		return h, err
	}
	// Unlike a diff, the log also names the files that a later commit changed back.
	// The flags override user settings that would change its output.
	files, err := git(ctx, root, "log", "--no-show-signature", "--root", "--format=",
		"--name-only", "-z", "--no-renames", "--diff-merges=separate", h.base+".."+h.head)
	if err != nil {
		return h, err
	}
	paths := gitPaths(p, strings.FieldsFunc(files, func(r rune) bool { return r == 0 }))
	// Without --full-history git drops a branch whose changes the merge discarded.
	h.log, err = git(ctx, root, append([]string{"log", "--no-show-signature", "--no-color",
		"--no-decorate", "--oneline", "--no-merges", "--full-history",
		h.base + ".." + h.head, "--"}, paths...)...)
	if err != nil {
		return h, err
	}
	h.diff, err = ci.GitDiff(ctx, ci.WithGitDir(root), ci.WithGitBase(h.base),
		ci.WithGitHead(h.head), ci.WithGitPaths(paths...))
	return h, err
}

// gitPaths selects the package directory and the changed files that p shares.
func gitPaths(p manifest.Package, files []string) []string {
	// Git reads wildcards differently from MatchShared, so it gets only exact paths.
	kept := []string{p.Dir}
	for _, file := range files {
		if p.MatchShared(file) && !slices.Contains(kept, file) {
			kept = append(kept, file)
		}
	}
	specs := make([]string, len(kept))
	for i, path := range kept {
		specs[i] = ":(top,literal)" + path
	}
	for _, file := range files {
		// Git also takes an exact path for a directory, so a shared file that became one
		// would bring in the files below it. An exclusion reaches below its path too: it
		// must not cover the package or a shared file.
		below := func(path string) bool { return inside(file, path) }
		covers := func(path string) bool { return path == file || inside(path, file) }
		spec := ":(top,literal,exclude)" + file
		if !inside(file, p.Dir) && !p.MatchShared(file) &&
			slices.ContainsFunc(kept[1:], below) && !slices.ContainsFunc(kept, covers) &&
			!slices.Contains(specs, spec) {
			specs = append(specs, spec)
		}
	}
	return specs
}

func inside(file, dir string) bool { return strings.HasPrefix(file, dir+"/") }

// previousTag returns the tag of the previous release, empty for the first one.
func previousTag(ctx context.Context, root string, p manifest.Package) (string, error) {
	tag, err := lowerTag(ctx, root, p, "--merged=HEAD")
	if err != nil || tag != "" {
		return tag, err
	}
	other, err := lowerTag(ctx, root, p)
	if other != "" {
		fmt.Fprintf(os.Stderr, "warning: %s is not in the history of HEAD, so %s %s is "+
			"described as the first release\n", other, p.Name, p.Version)
	}
	return "", err
}

// lowerTag returns the tag of the package with the highest version below the current one.
func lowerTag(ctx context.Context, root string, p manifest.Package, filter ...string,
) (string, error) {
	prefix := "refs/tags/" + p.Name + "-"
	args := append([]string{"for-each-ref", "--format=%(refname)"}, filter...)
	refs, err := git(ctx, root, append(args, prefix+"v*")...)
	if err != nil {
		return "", err
	}
	best := ""
	for ref := range strings.FieldsSeq(refs) {
		// The pattern also matches the tags of a package named <name>-v<anything>.
		version := strings.TrimPrefix(ref, prefix)
		if semver.Canonical(version) == version && semver.Compare(version, best) > 0 &&
			semver.Compare(version, "v"+p.Version) < 0 {
			best = version
		}
	}
	if best == "" {
		return "", nil
	}
	return p.Name + "-" + best, nil
}

func git(ctx context.Context, root string, args ...string) (string, error) {
	out, err := ci.CommandOutput(ctx, ci.WithCommand("git", args...),
		ci.WithCommandDir(root))
	if err != nil {
		return "", fmt.Errorf("git %s: %w", args[0], err)
	}
	return strings.TrimRight(out, "\n"), nil
}
