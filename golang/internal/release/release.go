// Package release keeps the tarballs of packages in the drafts and releases of GitHub.
package release

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"

	ci "github.com/megalomania428/go-lib-ci"
	"github.com/megalomania428/harness/golang/internal/manifest"
)

const draftTag = "v999"

var (
	newGitHubClient = ci.NewGitHubClient
	repoPart        = regexp.MustCompile(`^[A-Za-z0-9_.-]+$`)
	positive        = regexp.MustCompile(`^[1-9][0-9]*$`)
)

// Target is the draft or the release that a run publishes to. An empty Body keeps the
// text of an existing release.
type Target struct {
	Tag, Name, Body string
	Draft           bool
}

// Draft is the only draft, which all packages and branches share.
func Draft() (Target, error) {
	branch := ci.EnvDefault("GITHUB_HEAD_REF", os.Getenv("GITHUB_REF_NAME"))
	if branch == "" {
		return Target{}, errors.New("a draft needs GITHUB_HEAD_REF or GITHUB_REF_NAME")
	}
	return Target{Tag: draftTag, Name: "branch [" + branch + "] binaries",
		Body: "branch [" + branch + "] build from recent commit", Draft: true}, nil
}

// Tagged finds the package whose version the pushed tag releases. GitHub creates the
// missing tag of a release, so a wrong name must fail before any request.
func Tagged(packages []manifest.Package) (manifest.Package, error) {
	kind, tag := os.Getenv("GITHUB_REF_TYPE"), os.Getenv("GITHUB_REF_NAME")
	if kind != "tag" {
		return manifest.Package{}, fmt.Errorf("a release needs GITHUB_REF_TYPE=tag, got %q",
			kind)
	}
	for _, p := range packages {
		if tag == p.Name+"-v"+p.Version {
			return p, nil
		}
	}
	return manifest.Package{}, fmt.Errorf("tag %q does not match any package and version",
		tag)
}

// DryRun reads BULGE_DRY_RUN: 1 prints the changes instead of making them.
func DryRun() (bool, error) {
	switch value := os.Getenv("BULGE_DRY_RUN"); value {
	case "", "0":
		return false, nil
	case "1":
		return true, nil
	default:
		return false, fmt.Errorf("BULGE_DRY_RUN %q: expected 1, 0 or nothing", value)
	}
}

// Publisher works with the releases of GITHUB_REPOSITORY.
type Publisher struct {
	// DryRun makes the publisher print its actions and never reach GitHub.
	DryRun bool
	repo   string
	token  string
	log    io.Writer
	client *ci.GitHubClient
}

// NewPublisher needs GH_TOKEN, which only a dry run may lack. A token that the client
// refuses fails in both modes.
func NewPublisher(log io.Writer) (*Publisher, error) {
	dry, err := DryRun()
	if err != nil {
		return nil, err
	}
	repo := os.Getenv("GITHUB_REPOSITORY")
	parts := strings.Split(repo, "/")
	if len(parts) != 2 || slices.ContainsFunc(parts, func(part string) bool {
		return !repoPart.MatchString(part) || part == "." || part == ".."
	}) {
		return nil, fmt.Errorf("GITHUB_REPOSITORY %q: expected owner/name", repo)
	}
	p := &Publisher{DryRun: dry, repo: repo, log: log,
		token: strings.TrimSpace(os.Getenv("GH_TOKEN"))}
	if p.token == "" {
		if dry {
			return p, nil
		}
		return nil, errors.New("GH_TOKEN is required")
	}
	// The library prints replies of GitHub, which may echo the token.
	p.client, err = newGitHubClient(ci.WithGitHubRepo(repo), ci.WithGitHubToken(p.token),
		ci.WithGitHubStderr(io.Discard))
	if err != nil {
		return nil, p.fail("GitHub client of "+repo, err)
	}
	return p, nil
}

// Ensure creates or updates the target and returns its ID, 0 in a dry run.
func (p *Publisher) Ensure(ctx context.Context, target Target) (int64, error) {
	err := p.announce("ensure release repo=%s tag=%s draft=%t name=%q body=%q",
		p.repo, target.Tag, target.Draft, target.Name, target.Body)
	if err != nil || p.DryRun {
		return 0, err
	}
	opts := []ci.ReleaseOption{ci.WithReleaseTag(target.Tag),
		ci.WithReleaseDraft(target.Draft), ci.WithReleaseName(target.Name)}
	if target.Body != "" {
		opts = append(opts, ci.WithReleaseBody(target.Body))
	}
	action := "ensure release " + target.Tag + " of " + p.repo
	release, err := p.client.EnsureRelease(ctx, opts...)
	if err != nil {
		return 0, p.fail(action, err)
	}
	if release.ID <= 0 {
		return 0, fmt.Errorf("%s: GitHub returned release ID %d", action, release.ID)
	}
	return release.ID, nil
}

// releaseID reads BULGE_RELEASE_ID. Only a dry run may lack it and gets 0 then.
func (p *Publisher) releaseID() (int64, error) {
	value := os.Getenv("BULGE_RELEASE_ID")
	if value == "" && p.DryRun {
		return 0, nil
	}
	id, err := strconv.ParseInt(value, 10, 64)
	if err != nil || !positive.MatchString(value) {
		return 0, fmt.Errorf("BULGE_RELEASE_ID %q: expected a positive decimal number", value)
	}
	return id, nil
}

// announce names every action before it starts: waits of the library are silent.
func (p *Publisher) announce(format string, args ...any) error {
	if p.DryRun {
		format = "dry-run: " + format
	}
	if _, err := fmt.Fprintf(p.log, format+"\n", args...); err != nil {
		return fmt.Errorf("print the action: %w", err)
	}
	return nil
}

// fail keeps the action in the error and hides the token.
func (p *Publisher) fail(action string, err error) error {
	return fmt.Errorf("%s: %s", action, strings.ReplaceAll(err.Error(), p.token, "***"))
}
