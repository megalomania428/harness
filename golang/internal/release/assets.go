// Package release uploads the tarball of a package and downloads it from the draft.
package release

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	ci "github.com/megalomania428/go-lib-ci"
	"github.com/megalomania428/harness/golang/internal/manifest"
)

// attemptSuffix is the attempt of the run at the end of a draft tarball name.
var attemptSuffix = regexp.MustCompile(`(?:0|[1-9][0-9]*)\.tgz$`)

// Upload puts the only file of dir, which must have this name, into the release
// BULGE_RELEASE_ID and replaces the asset of the same name.
func (p *Publisher) Upload(ctx context.Context, dir, name string) error {
	id, err := p.releaseID()
	if err != nil {
		return err
	}
	if err := p.checkTarball(dir, name); err != nil {
		return err
	}
	path := filepath.Join(dir, name)
	err = p.announce("upload asset repo=%s release=%s path=%s", p.repo, label(id), path)
	if err != nil || p.DryRun {
		return err
	}
	_, err = p.client.UploadAsset(ctx, ci.WithAssetRelease(id), ci.WithAssetPath(path),
		ci.WithAssetName(name), ci.WithAssetReplace(true), ci.WithAssetRetries(3),
		ci.WithAssetResponseTimeout(33*time.Second))
	if err != nil {
		return p.fail(fmt.Sprintf("upload %s to release %d of %s", name, id, p.repo), err)
	}
	return nil
}

// Fetch downloads BULGE_ASSET of the draft BULGE_RELEASE_ID into the emptied dir. After
// a failure dir is removed, so that the tests never take a partial file for a tarball.
func (p *Publisher) Fetch(ctx context.Context, pkg manifest.Package, dir string) error {
	id, err := p.releaseID()
	if err != nil {
		return err
	}
	name, err := p.assetName(pkg)
	if err != nil {
		return err
	}
	if !p.DryRun {
		if err := os.RemoveAll(dir); err != nil {
			return err
		}
	}
	err = p.announce("fetch asset repo=%s release=%s name=%s dir=%s", p.repo, label(id),
		cmp.Or(name, "<asset>"), dir)
	if err != nil || p.DryRun {
		return err
	}
	_, err = p.client.FetchRelease(ctx, ci.WithFetchReleaseID(id), ci.WithFetchAsset(name),
		ci.WithFetchDestDir(dir), ci.WithFetchFileMode(0o644), ci.WithFetchStdout(p.log))
	if err == nil {
		// The library does not check for a cancellation after the final rename.
		err = ctx.Err()
	}
	if err != nil {
		err = p.fail(fmt.Sprintf("fetch %s of release %d of %s", name, id, p.repo), err)
		return errors.Join(err, os.RemoveAll(dir))
	}
	return nil
}

// checkTarball allows a dry run without a built tarball, but not with a wrong one.
func (p *Publisher) checkTarball(dir, name string) error {
	entries, err := os.ReadDir(dir)
	if p.DryRun && (errors.Is(err, fs.ErrNotExist) || err == nil && len(entries) == 0) {
		return nil
	}
	if err != nil {
		return err
	}
	if len(entries) == 1 && entries[0].Name() == name && entries[0].Type().IsRegular() {
		return nil
	}
	found := make([]string, 0, len(entries))
	for _, entry := range entries {
		found = append(found, entry.Name())
	}
	return fmt.Errorf("%s: expected only the regular file %s, found [%s]", dir, name,
		strings.Join(found, " "))
}

// assetName reads BULGE_ASSET, which only a dry run may lack. The name belongs to the
// package and the current run, but keeps the attempt of its build: a rerun of the
// failed tests alone has a later one.
func (p *Publisher) assetName(pkg manifest.Package) (string, error) {
	name := os.Getenv("BULGE_ASSET")
	if name == "" && p.DryRun {
		return "", nil
	}
	expected := pkg.TarballName(pkg.BuildVersion(manifest.ModeDraft))
	prefix := attemptSuffix.ReplaceAllString(expected, "")
	if !attemptSuffix.MatchString(name) ||
		attemptSuffix.ReplaceAllString(name, "") != prefix {
		return "", fmt.Errorf("BULGE_ASSET %q: expected %s<attempt>.tgz", name, prefix)
	}
	return name, nil
}

// label names the release in the log, a dry run may not know its ID.
func label(id int64) string {
	if id == 0 {
		return "<release-id>"
	}
	return strconv.FormatInt(id, 10)
}
