// Package manifest checks every field of a recipe and resolves its jobs.
package manifest

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"reflect"
	"regexp"
	"strings"
	"unicode"

	"gopkg.in/yaml.v3"
)

type recipe struct {
	Image  string       `yaml:"image"`
	Shared []string     `yaml:"shared"`
	Deps   []Dependency `yaml:"deps"`
	Tests  struct {
		Pre  *section `yaml:"pre"`
		Post *section `yaml:"post"`
	} `yaml:"tests"`
}

type options struct {
	Runner  string   `yaml:"runner"`
	Timeout *int     `yaml:"timeout"`
	Image   string   `yaml:"image"`
	Host    *bool    `yaml:"host"`
	Steps   []string `yaml:"steps"`
}

type section struct {
	Options options   `yaml:",inline"`
	Jobs    []testJob `yaml:"jobs"`
}

type testJob struct {
	Options options `yaml:",inline"`
	Name    string  `yaml:"name"`
}

var repoPattern = regexp.MustCompile(`^[A-Za-z0-9-]+/[A-Za-z0-9_.-]+$`)
var versionTag = regexp.MustCompile(`v[0-9]`)

func parseRecipe(data []byte, p *Package) error {
	decoder := yaml.NewDecoder(bytes.NewReader(data))
	var doc, extra yaml.Node
	if err := decoder.Decode(&doc); err != nil {
		return fmt.Errorf("$: %w", err)
	}
	if err := decoder.Decode(&extra); !errors.Is(err, io.EOF) {
		return fmt.Errorf("$: expected exactly one YAML document (next decode: %v)", err)
	}
	var cfg recipe
	if err := validateNode(doc.Content[0], reflect.TypeOf(cfg), "$"); err != nil {
		return err
	}
	if err := doc.Decode(&cfg); err != nil {
		return fmt.Errorf("$: %w", err)
	}
	if cfg.Image == "" {
		return errors.New("image: required")
	}
	for i, pattern := range cfg.Shared {
		if !validGlob(pattern) {
			return fmt.Errorf("shared[%d]: invalid root-relative path or glob %q", i, pattern)
		}
	}
	seen := make(map[string]bool)
	for i, dep := range cfg.Deps {
		if field := invalidDependency(dep, seen); field != "" {
			return fmt.Errorf("deps[%d].%s: invalid or repeated value", i, field)
		}
		seen[dep.Name] = true
	}
	base := Job{Image: cfg.Image, Runner: "ubuntu-24.04", Timeout: 22}
	pre, err := jobs("pre", cfg.Tests.Pre, base)
	if err != nil {
		return err
	}
	post, err := jobs("post", cfg.Tests.Post, base)
	p.Image, p.Shared, p.Deps, p.Pre, p.Post = cfg.Image, cfg.Shared, cfg.Deps, pre, post
	return err
}

func invalidDependency(dep Dependency, seen map[string]bool) string {
	_, repo, _ := strings.Cut(dep.Repo, "/")
	switch {
	case !namePattern.MatchString(dep.Name) || seen[dep.Name]:
		return "name"
	case !repoPattern.MatchString(dep.Repo) || repo == "." || repo == "..":
		return "repo"
	case !versionTag.MatchString(dep.Tag) || strings.ContainsFunc(dep.Tag, unicode.IsSpace):
		return "tag"
	case !strings.HasSuffix(dep.Asset, ".tgz") || dep.Asset == ".tgz" ||
		strings.ContainsAny(dep.Asset, `/\`) ||
		strings.ContainsFunc(dep.Asset, unicode.IsControl):
		return "asset"
	}
	return ""
}

func jobs(prefix string, spec *section, base Job) ([]Job, error) {
	if spec == nil {
		return nil, nil
	}
	field := "tests." + prefix
	main, err := expand(spec.Options, base, field, prefix)
	if err != nil {
		return nil, err
	}
	result := []Job{main}
	seen := make(map[string]bool)
	for i, item := range spec.Jobs {
		key := fmt.Sprintf("%s.jobs[%d]", field, i)
		if !namePattern.MatchString(item.Name) || seen[item.Name] {
			return nil, fmt.Errorf("%s.name: invalid or repeated name %q", key, item.Name)
		}
		seen[item.Name] = true
		job, err := expand(item.Options, main, key, prefix+"-"+item.Name)
		if err != nil {
			return nil, err
		}
		result = append(result, job)
	}
	return result, nil
}

func expand(cfg options, base Job, key, target string) (Job, error) {
	if len(cfg.Steps) == 0 {
		return Job{}, fmt.Errorf("%s.steps: at least one step is required", key)
	}
	base.Target, base.Steps = target, cfg.Steps
	if cfg.Runner != "" {
		base.Runner = cfg.Runner
	}
	if cfg.Timeout != nil {
		if *cfg.Timeout < 1 || *cfg.Timeout > 360 {
			return Job{}, fmt.Errorf("%s.timeout: expected 1 to 360", key)
		}
		base.Timeout = *cfg.Timeout
	}
	if cfg.Host != nil {
		base.Host = *cfg.Host
	}
	if cfg.Image != "" {
		if cfg.Host != nil && *cfg.Host {
			return Job{}, fmt.Errorf("%s.image: conflicts with host: true", key)
		}
		base.Image, base.Host = cfg.Image, false
	}
	return base, nil
}
