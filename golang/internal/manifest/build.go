// Package manifest names the package, the mode and the tarball of a build.
package manifest

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	ci "github.com/megalomania428/go-lib-ci"
)

// Modes of BULGE_MODE.
const (
	ModeDraft   = "draft"
	ModeRelease = "release"
)

// Mode reads BULGE_MODE, a draft by default.
func Mode() (string, error) {
	mode := ci.EnvDefault("BULGE_MODE", ModeDraft)
	if mode != ModeDraft && mode != ModeRelease {
		return "", fmt.Errorf("BULGE_MODE %q: expected draft or release", mode)
	}
	return mode, nil
}

// Current loads the package named by BULGE_PACKAGE.
func Current(ctx context.Context, root string) (Package, error) {
	packages, err := Load(ctx, root)
	if err != nil {
		return Package{}, err
	}
	name := os.Getenv("BULGE_PACKAGE")
	for _, p := range packages {
		if p.Name == name {
			return p, nil
		}
	}
	return Package{}, fmt.Errorf("unknown package %q in BULGE_PACKAGE", name)
}

// BuildVersion adds the run and its attempt to the version of a draft.
func (p Package) BuildVersion(mode string) string {
	if mode == ModeRelease {
		return p.Version
	}
	return p.Version + "-dev." + ci.EnvDefault("GITHUB_RUN_NUMBER", "0") + "." +
		ci.EnvDefault("GITHUB_RUN_ATTEMPT", "0")
}

// TarballName is the name of the release asset with this version.
func (p Package) TarballName(version string) string {
	return p.Name + "-" + strings.ReplaceAll(version, ".", "_") + ".tgz"
}

// OutDir holds the only tarball of the package.
func (p Package) OutDir(root string) string {
	return filepath.Join(root, ".bulge", "out", p.Name)
}
