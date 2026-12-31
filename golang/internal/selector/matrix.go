// Package selector builds the include matrices of the selected packages.
package selector // cspell:ignore pkgs

import (
	"context"
	"fmt"
	"os"
	"slices"
	"strings"
	"time"

	ci "github.com/megalomania428/go-lib-ci"
	"github.com/megalomania428/harness/golang/internal/manifest"
)

// Matrix represents a GitHub Actions include-only strategy.
type Matrix[T any] struct {
	Include []T `json:"include"`
}

// Entry carries a package and its independent job matrices.
type Entry struct {
	Package string           `json:"package"`
	HasPre  bool             `json:"has_pre"`
	Pre     *Matrix[TestJob] `json:"pre"`
	HasPost bool             `json:"has_post"`
	Post    *Matrix[TestJob] `json:"post"`
	Deps    []DepVersion     `json:"deps"`
}

// TestJob contains only the settings consumed at the workflow boundary.
type TestJob struct {
	Target  string `json:"target"`
	Runner  string `json:"runner"`
	Timeout int    `json:"timeout"`
}

// DepVersion deliberately omits the repository so the recipe remains its source.
type DepVersion struct {
	Name  string `json:"name"`
	Tag   string `json:"tag"`
	Asset string `json:"asset"`
}

// Result contains the data written to the workflow outputs.
type Result struct {
	Packages  Matrix[Entry]
	Mode, Tag string
}

// MakeMatrix selects packages and resolves their workflow inputs once.
func MakeMatrix(
	ctx context.Context, root string, pkgs []manifest.Package,
) (Result, error) {
	event := os.Getenv("GITHUB_EVENT_NAME")
	selected, tag, err := selectPackages(ctx, root, event, pkgs)
	if err != nil {
		return Result{}, err
	}
	result := Result{Packages: Matrix[Entry]{Include: make([]Entry, 0, len(selected))},
		Mode: "draft", Tag: tag}
	if tag != "" {
		result.Mode = "release"
	}
	fresh := event == "schedule" || event == "workflow_dispatch"
	api := resolver{
		client: ci.NewHTTPClient(10 * time.Second), base: "https://api.github.com",
		token: os.Getenv("GH_TOKEN"), cache: make(map[string][]ci.Release),
	}
	api.client.Timeout = 22 * time.Second
	for _, p := range selected {
		item := Entry{Package: p.Name, Deps: make([]DepVersion, 0, len(p.Deps))}
		if tag == "" {
			item.Pre, item.Post = testMatrix(p.Pre), testMatrix(p.Post)
			item.HasPre, item.HasPost = item.Pre != nil, item.Post != nil
		}
		for _, dep := range p.Deps {
			version := DepVersion{Name: dep.Name, Tag: dep.Tag, Asset: dep.Asset}
			if fresh {
				if api.token == "" && os.Getenv("GITHUB_ACTIONS") == "true" {
					return Result{}, fmt.Errorf("set GH_TOKEN to read releases for %s", p.Name)
				}
				version, err = api.latest(ctx, dep)
				if err != nil {
					return Result{}, fmt.Errorf("%s dependency %s: %w", p.Name, dep.Name, err)
				}
			}
			item.Deps = append(item.Deps, version)
		}
		result.Packages.Include = append(result.Packages.Include, item)
	}
	slices.SortFunc(result.Packages.Include, func(a, b Entry) int {
		return strings.Compare(a.Package, b.Package)
	})
	return result, nil
}

func testMatrix(jobs []manifest.Job) *Matrix[TestJob] {
	if len(jobs) == 0 {
		return nil
	}
	result := &Matrix[TestJob]{Include: make([]TestJob, 0, len(jobs))}
	for _, job := range jobs {
		result.Include = append(result.Include, TestJob{job.Target, job.Runner, job.Timeout})
	}
	return result
}
