// Package selector translates GitHub events into package and job matrices.
package selector // cspell:ignore pkgs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path"
	"slices"
	"strings"
	"unicode"

	ci "github.com/megalomania428/go-lib-ci"
	"github.com/megalomania428/harness/golang/internal/manifest"
)

func selectPackages(ctx context.Context, root, event string, pkgs []manifest.Package) (
	[]manifest.Package, string, error,
) {
	list := strings.FieldsFunc(os.Getenv("BULGE_PACKAGES"), func(r rune) bool {
		return r == ',' || unicode.IsSpace(r)
	})
	if os.Getenv("BULGE_PACKAGES") != "" && event != "" && event != "workflow_dispatch" {
		return nil, "", fmt.Errorf("BULGE_PACKAGES is not supported on %s", event)
	}
	switch event {
	case "", "workflow_dispatch":
		if len(list) == 0 {
			return pkgs, "", nil
		}
		selected, err := selectList(pkgs, list)
		return selected, "", err
	case "schedule":
		return pkgs, "", nil
	case "pull_request":
		selected, err := selectPR(ctx, root, pkgs)
		return selected, "", err
	case "push":
		if os.Getenv("GITHUB_REF_TYPE") != "tag" {
			return nil, "", errors.New("push requires a tag")
		}
		tag := os.Getenv("GITHUB_REF_NAME")
		for _, p := range pkgs {
			if tag == p.Name+"-v"+p.Version {
				return []manifest.Package{p}, tag, nil
			}
		}
		return nil, "", fmt.Errorf("tag %q does not match any package name and version", tag)
	default:
		return nil, "", fmt.Errorf("unsupported GitHub event %q", event)
	}
}

func selectList(pkgs []manifest.Package, list []string) ([]manifest.Package, error) {
	wanted := make(map[string]bool)
	for _, name := range list {
		wanted[name] = true
	}
	var selected []manifest.Package
	for _, p := range pkgs {
		if wanted[p.Name] {
			selected = append(selected, p)
			delete(wanted, p.Name)
		}
	}
	for _, name := range list {
		if wanted[name] {
			return nil, fmt.Errorf("unknown package %q in BULGE_PACKAGES", name)
		}
	}
	return selected, nil
}

func selectPR(ctx context.Context, root string, pkgs []manifest.Package) (
	[]manifest.Package, error,
) {
	eventPath, repo := os.Getenv("GITHUB_EVENT_PATH"), os.Getenv("GITHUB_REPOSITORY")
	if err := guardPR(eventPath, repo); err != nil {
		return nil, err
	}
	base := os.Getenv("GITHUB_BASE_REF")
	if base == "" {
		return nil, errors.New("GITHUB_BASE_REF is required on pull_request")
	}
	files, err := ci.GitChangedFiles(ctx, ci.WithGitDir(root),
		ci.WithGitBase("refs/remotes/origin/"+base), ci.WithGitMergeBase(true))
	if err != nil {
		return nil, fmt.Errorf("pull_request diff: %w", err)
	}
	if slices.ContainsFunc(files, globalChange) {
		return pkgs, nil
	}
	var selected []manifest.Package
	for _, p := range pkgs {
		if slices.ContainsFunc(files, func(file string) bool {
			return strings.HasPrefix(file, p.Dir+"/") || p.MatchShared(file)
		}) {
			selected = append(selected, p)
		}
	}
	return selected, nil
}

func globalChange(file string) bool {
	name := path.Base(file)
	return strings.HasPrefix(file, "golang/") ||
		strings.HasPrefix(file, ".github/actions/") ||
		file == ".github/workflows/build.yaml" || (path.Dir(file) == ".github/workflows" &&
		strings.HasPrefix(name, "bulge-") && strings.HasSuffix(name, ".yaml"))
}

func guardPR(file, repository string) error {
	if file == "" || repository == "" {
		return errors.New("pull_request requires GITHUB_EVENT_PATH and GITHUB_REPOSITORY")
	}
	data, err := os.ReadFile(file)
	if err != nil {
		return err
	}
	var event struct {
		PR struct {
			Head struct {
				Repo struct {
					Name string `json:"full_name"`
				}
			}
			User struct{ Login string }
		} `json:"pull_request"`
	}
	if err := json.Unmarshal(data, &event); err != nil {
		return fmt.Errorf("pull_request event: %w", err)
	}
	if event.PR.Head.Repo.Name == "" || event.PR.User.Login == "" {
		return errors.New("pull_request event requires head repository and user.login")
	}
	if !strings.EqualFold(event.PR.Head.Repo.Name, repository) ||
		strings.EqualFold(event.PR.User.Login, "dependabot[bot]") {
		return errors.New("pull requests from forks or Dependabot are not supported")
	}
	return nil
}
