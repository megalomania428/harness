// Package manifest loads and validates the build recipes in the working tree.
package manifest

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"regexp"
	"slices"
	"strings"

	ci "github.com/megalomania428/go-lib-ci"
)

var namePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]*$`)

const versionPart = `(0|[1-9][0-9]*)`

var versionPattern = regexp.MustCompile(
	`^` + versionPart + `\.` + versionPart + `\.` + versionPart +
		`(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$`,
)

// Package keeps the directory name separate from the npm package name.
type Package struct {
	Name, Dir, Version, NPMName, Image string
	Shared                             []string
	Deps                               []Dependency
	Pre, Post                          []Job
}

// Dependency pins a tarball from a GitHub release.
type Dependency struct {
	Name, Repo, Tag, Asset string
}

// Job holds the resolved execution settings for one target.
type Job struct {
	Target, Runner, Image string
	Timeout               int
	Host                  bool
	Steps                 []string
}

// Load reads the working tree, including new recipes visible to Git.
func Load(ctx context.Context, dir string) ([]Package, error) {
	files, err := ci.CommandOutput(ctx, ci.WithCommandDir(dir),
		ci.WithCommand("git", "ls-files", "--cached", "--others", "--exclude-standard", "-z"))
	if err != nil {
		return nil, fmt.Errorf("list recipes: %w", err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	paths := strings.Split(files, "\x00")
	slices.Sort(paths)
	seen := make(map[string]string)
	var packages []Package
	var problems []error
	for _, file := range slices.Compact(paths) {
		if path.Base(file) != "build.yaml" || file == ".github/workflows/build.yaml" {
			continue
		}
		info, err := root.Lstat(file)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		p := Package{Dir: path.Dir(file), Name: path.Base(path.Dir(file))}
		if err == nil {
			switch {
			case !info.Mode().IsRegular():
				err = errors.New("recipe must be a regular file")
			case !namePattern.MatchString(p.Name):
				err = fmt.Errorf("invalid package directory %q", p.Dir)
			case seen[p.Name] != "":
				err = fmt.Errorf("duplicate package %q, also at %s", p.Name, seen[p.Name])
			default:
				seen[p.Name] = file
				err = loadPackage(root, file, &p)
			}
		}
		if err != nil {
			problems = append(problems, fmt.Errorf("%s: %w", file, err))
		} else {
			packages = append(packages, p)
		}
	}
	slices.SortFunc(packages, func(a, b Package) int {
		return strings.Compare(a.Name, b.Name)
	})
	return packages, errors.Join(problems...)
}

func loadPackage(root *os.Root, recipePath string, p *Package) error {
	file := path.Join(p.Dir, "package.json")
	info, err := root.Lstat(file)
	if err != nil {
		return fmt.Errorf("%s: %w", file, err)
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("%s: package.json must be a regular file", file)
	}
	data, err := root.ReadFile(file)
	if err != nil {
		return err
	}
	var pkg map[string]json.RawMessage
	if err := json.Unmarshal(data, &pkg); err != nil {
		return fmt.Errorf("%s: %w", file, err)
	}
	if err := json.Unmarshal(pkg["version"], &p.Version); err != nil ||
		!validVersion(p.Version) {
		return fmt.Errorf("%s: version: expected SemVer without dev or build metadata", file)
	}
	if raw := pkg["name"]; raw != nil {
		if err := json.Unmarshal(raw, &p.NPMName); err != nil {
			return fmt.Errorf("%s: name: %w", file, err)
		}
	}
	data, err = root.ReadFile(recipePath)
	if err != nil {
		return err
	}
	return parseRecipe(data, p)
}

func validVersion(version string) bool {
	if !versionPattern.MatchString(version) {
		return false
	}
	_, pre, _ := strings.Cut(version, "-")
	for id := range strings.SplitSeq(pre, ".") {
		if id == "dev" || (len(id) > 1 && id[0] == '0' &&
			strings.Trim(id, "0123456789") == "") {
			return false
		}
	}
	return true
}
