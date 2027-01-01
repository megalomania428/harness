// Package pack builds the npm tarball of a package in its image.
package pack

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"github.com/megalomania428/harness/golang/internal/manifest"
	"github.com/megalomania428/harness/golang/internal/run"
)

const built = "tarball.tgz"

// Packing the extracted tarball again leaves package.json of the work tree as it is.
const script = `
file=$(npm pack --ignore-scripts --pack-destination "${TMPDIR}" | tail -n 1)
if [[ -n ${DRAFT_VERSION} ]]; then
	tar -xzf "${TMPDIR}/${file}" -C "${TMPDIR}"
	cd -- "${TMPDIR}/package"
	npm pkg set "version=${DRAFT_VERSION}"
	file=$(npm pack --ignore-scripts --pack-destination "${TMPDIR}" | tail -n 1)
fi
mv -- "${TMPDIR}/${file}" "${TMPDIR}/` + built + `"
`

// Pack leaves the new tarball alone in the output directory and prints its path.
func Pack(ctx context.Context, root string, p manifest.Package) (err error) {
	mode, err := manifest.Mode()
	if err != nil {
		return err
	}
	if p.NPMName == "" {
		return fmt.Errorf("%s/package.json: name is empty", p.Dir)
	}
	version, draft := p.BuildVersion(mode), ""
	if mode == manifest.ModeDraft {
		draft = version
	}
	if err := os.RemoveAll(p.OutDir(root)); err != nil {
		return err
	}
	container, err := run.NewContainer(ctx, root, p.Image)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, container.Close()) }()
	if err := container.Run(ctx, filepath.Join(root, p.Dir),
		[]string{"DRAFT_VERSION=" + draft}, script); err != nil {
		return fmt.Errorf("pack %s: %w", p.Name, err)
	}
	file := filepath.Join(container.Temp, built)
	if err := verify(file, p.NPMName, version); err != nil {
		return fmt.Errorf("pack %s: %w", p.Name, err)
	}
	target := filepath.Join(p.OutDir(root), p.TarballName(version))
	if err := publish(file, target); err != nil {
		return err
	}
	fmt.Println(target)
	return nil
}

// verify reads the whole file: a damaged tail only shows at the end of the gzip stream.
func verify(file, name, version string) error {
	in, err := os.Open(file)
	if err != nil {
		return err
	}
	defer in.Close()
	unzipped, err := gzip.NewReader(in)
	if err != nil {
		return err
	}
	found := false
	for archive := tar.NewReader(unzipped); ; {
		header, err := archive.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return fmt.Errorf("read the tarball: %w", err)
		}
		if header.Name != "package/package.json" {
			continue
		}
		var got struct{ Name, Version string }
		if err := json.NewDecoder(archive).Decode(&got); err != nil {
			return fmt.Errorf("package/package.json in the tarball: %w", err)
		}
		if got.Name != name || got.Version != version {
			return fmt.Errorf("the tarball is %s@%s, expected %s@%s",
				got.Name, got.Version, name, version)
		}
		found = true
	}
	if !found {
		return errors.New("no package/package.json in the tarball")
	}
	if _, err := io.Copy(io.Discard, unzipped); err != nil {
		return fmt.Errorf("read the tarball: %w", err)
	}
	return nil
}

// publish copies because the temporary directory may be on another file system. The
// output directory never holds a partial file.
func publish(from, to string) (err error) {
	dir := filepath.Dir(to)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return err
	}
	in, err := os.Open(from)
	if err != nil {
		return err
	}
	defer in.Close()
	part, err := os.CreateTemp(filepath.Dir(dir), ".pack-")
	if err != nil {
		return err
	}
	_, err = io.Copy(part, in)
	err = errors.Join(err, part.Chmod(0o644), part.Close())
	if err == nil {
		err = os.Rename(part.Name(), to)
	}
	if err != nil {
		return errors.Join(err, os.Remove(part.Name()))
	}
	return nil
}
