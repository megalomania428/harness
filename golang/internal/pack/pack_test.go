package pack // cspell:ignore pipefail

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/megalomania428/harness/golang/internal/manifest"
)

// cleanEnv drops the variables that the code reads from the runner.
func cleanEnv(t *testing.T) {
	t.Helper()
	for _, kv := range os.Environ() {
		key, _, _ := strings.Cut(kv, "=")
		if strings.HasPrefix(key, "BULGE_") || strings.HasPrefix(key, "GITHUB_") ||
			key == "GH_TOKEN" {
			t.Setenv(key, "") // Registers the restore of the inherited value.
			if err := os.Unsetenv(key); err != nil {
				t.Fatal(err)
			}
		}
	}
	t.Setenv("TMPDIR", t.TempDir())
	t.Setenv("BULGE_CACHE_DIR", t.TempDir())
}

func tarball(t *testing.T, file, content string) []byte {
	t.Helper()
	var out bytes.Buffer
	zipped := gzip.NewWriter(&out)
	archive := tar.NewWriter(zipped)
	header := &tar.Header{Name: file, Mode: 0o644, Size: int64(len(content))}
	if err := archive.WriteHeader(header); err != nil {
		t.Fatal(err)
	}
	if _, err := archive.Write([]byte(content)); err != nil {
		t.Fatal(err)
	}
	if err := errors.Join(archive.Close(), zipped.Close()); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

// fakePodman answers run by putting the prepared tarball into HOME of the container.
func fakePodman(t *testing.T, data []byte) (dir string) {
	t.Helper()
	dir = t.TempDir()
	const fake = `#!/usr/bin/env bash
set -euo pipefail
dir=$(dirname -- "$0")
printf '%s\n' "$1" >>"$dir/calls"
[[ $1 != run ]] || printf '%s\n' "$@" >"$dir/argv"
for arg in "$@"; do
	[[ $1 != run || $arg != HOME=* ]] || cp -- "$dir/tarball.tgz" "${arg#HOME=}/tarball.tgz"
done
`
	if err := os.WriteFile(filepath.Join(dir, "podman"), []byte(fake), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "tarball.tgz"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	return dir
}

func TestPack(t *testing.T) {
	const manifestFile = "package/package.json"
	json := func(name, version string) string {
		return `{"name":"` + name + `","version":"` + version + `"}`
	}
	release := tarball(t, manifestFile, json("@o/alpha", "1.2.3"))
	damaged := slices.Clone(release)
	damaged[len(damaged)-8] ^= 0xff // The first byte of the CRC-32 of the trailer.
	tests := []struct {
		name     string
		mode     string
		npm      string
		data     []byte
		want     string
		noPodman bool
	}{
		{name: "draft", npm: "@o/alpha", want: "alpha-1_2_3-dev_12_1.tgz",
			data: tarball(t, manifestFile, json("@o/alpha", "1.2.3-dev.12.1"))},
		{name: "release", mode: "release", npm: "@o/alpha", data: release,
			want: "alpha-1_2_3.tgz"},
		{name: "no npm name", mode: "release", data: release, noPodman: true},
		{name: "wrong mode", mode: "other", npm: "@o/alpha", data: release, noPodman: true},
		{name: "other name", mode: "release", npm: "@o/beta", data: release},
		{name: "other version", npm: "@o/alpha", data: release},
		{name: "no package.json", mode: "release", npm: "@o/alpha",
			data: tarball(t, "package/index.js", "")},
		{name: "not gzip", mode: "release", npm: "@o/alpha", data: []byte("plain text")},
		{name: "cut tail", mode: "release", npm: "@o/alpha", data: release[:len(release)-4]},
		{name: "damaged checksum", mode: "release", npm: "@o/alpha", data: damaged},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			cleanEnv(t)
			t.Setenv("GITHUB_RUN_NUMBER", "12")
			t.Setenv("GITHUB_RUN_ATTEMPT", "1")
			t.Setenv("BULGE_MODE", tt.mode)
			podman := fakePodman(t, tt.data)
			root := t.TempDir()
			p := manifest.Package{Name: "alpha", Dir: "pkg", Version: "1.2.3",
				NPMName: tt.npm, Image: "image"}
			old := filepath.Join(p.OutDir(root), "old.tgz")
			if err := os.MkdirAll(filepath.Join(root, p.Dir), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(p.OutDir(root), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(old, nil, 0o600); err != nil {
				t.Fatal(err)
			}
			log, err := os.Create(filepath.Join(t.TempDir(), "stdout"))
			if err != nil {
				t.Fatal(err)
			}
			defer log.Close()
			stdout := os.Stdout
			os.Stdout = log
			err = Pack(context.Background(), root, p)
			os.Stdout = stdout
			if (err == nil) != (tt.want != "") {
				t.Fatalf("Pack() error = %v, want %q", err, tt.want)
			}
			printed, err := os.ReadFile(log.Name())
			if err != nil {
				t.Fatal(err)
			}
			if tt.noPodman {
				if _, err := os.Stat(filepath.Join(podman, "calls")); !errors.Is(err,
					fs.ErrNotExist) {
					t.Errorf("podman ran: %v", err)
				}
				return
			}
			if tt.want != "" {
				draft := "1.2.3-dev.12.1"
				if tt.mode == "release" {
					draft = ""
				}
				argv, err := os.ReadFile(filepath.Join(podman, "argv"))
				if err != nil || !strings.Contains(string(argv),
					"\n--env\nDRAFT_VERSION="+draft+"\n") {
					t.Errorf("DRAFT_VERSION is not %q: %s %v", draft, argv, err)
				}
			}
			entries, err := os.ReadDir(p.OutDir(root))
			if err != nil && !errors.Is(err, fs.ErrNotExist) {
				t.Fatal(err)
			}
			var files []string
			for _, entry := range entries {
				files = append(files, entry.Name())
			}
			var want []string
			wantPrinted := ""
			if tt.want != "" {
				want = []string{tt.want}
				wantPrinted = filepath.Join(p.OutDir(root), tt.want) + "\n"
				got, err := os.ReadFile(filepath.Join(p.OutDir(root), tt.want))
				if err != nil || !bytes.Equal(got, tt.data) {
					t.Errorf("published file differs: %v", err)
				}
			}
			if !slices.Equal(files, want) {
				t.Errorf("out = %q, want %q", files, want)
			}
			if string(printed) != wantPrinted {
				t.Errorf("stdout = %q, want %q", printed, wantPrinted)
			}
			parts, err := filepath.Glob(filepath.Join(root, ".bulge", "out", ".pack-*"))
			if err != nil || len(parts) != 0 {
				t.Errorf("partial files: %q, %v", parts, err)
			}
		})
	}
}
